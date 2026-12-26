// Members, roles and who may do what (multiplayer v1, step 1: research/multiplayer-and-team.md (Firmkit company files) §2;
// the members tool and its pages: src/mcp/mcp-members.ts).
//
// A company has one owner (company.user_id: billing, the
// wallet, live payments, the Stripe account in their name) and up to
// MEMBERS_MAX others in company_member (migration 0072), each "admin" or
// "member"; MEMBERS_MAX_PAID once the owner has paid (paid-limits.ts
// isPaidCompany). Seats are free; billing stays with the owner. A person joins by
// an emailed invite they accept signed in as that email (Google, or a
// sign-in link emailed to it); their own agent then sees the company in listCompanies. An owner
// invite (the owner only) hands the company over in one step: accepting it
// makes them the owner at once, and the inviter an admin or out of the team,
// as the new owner chose on the page (handOver, handover.ts,
// the same as accepting a transfer to someone in the team already).
//
// One permission check: roleOf (the caller's role now, on every request)
// and toolRole (the least role a tool call needs: tool-roles.ts). Owner >
// admin > member.
// - member: the work. Documents, apps on preview (deploy, test, scripts on
//   the preview database), repos, files, mail, cards proposed, Stripe in
//   test mode and live reads, new secrets added by link, the trash. Said
//   plainly (terms, /docs): a member prepares changes; an admin or the
//   owner puts them live, and their apps' use spends the owner's usage
//   wallet up to the company's cap. Not: going live (promoteApp,
//   rollbackApp, deployApp goLive, production scripts and imports: admin),
//   replacing an existing secret (admin), nor the live code of an app the
//   owner let move live money on its own (stripeRule: liveRuleBlock, the
//   owner). A version a member deployed or put live gets no secrets and no
//   live Stripe key (apps.ts trusted): only what an admin or the owner put
//   there does.
// - admin: also going live (the live site and apps, their checkout links
//   included), the company's settings and who is in it: members (invite
//   members, remove members), name and slug, domains and email domains,
//   secrets deleted, social accounts, deciding cards
//   (posts and email in the company's name), restoring an app's database,
//   deleting repos and sign-ups, revoking an app's live Stripe rule,
//   replacing secrets. Any card on the live Stripe account (a live request,
//   verification, an app's live rule, live branding) only the owner
//   approves (mcp-apps.ts decide).
// - owner: money and the company itself. Live Stripe writes and allowing an
//   app's live rule (confirm links only the owner can open), setting up live
//   payments, the plan, billing and the wallet (all the owner's own
//   account), buying domains (the page), deleting the company, admins
//   (invite, promote, remove), ownership transfer.
// A tool not in TOOL_ROLES (tool-roles.ts) needs the owner (fail closed); a check suite
// keeps every tool in it.
//
// Until migration 0072 is applied, every query here falls back to the
// owner alone (membersMissing): nothing breaks, teams just aren't on.
import { blockKeys, isMissing } from "./claude-org";
import { refusedBySharing } from "../capabilities/payments/stripe-sharing";
import { isPaidCompany, paidCeiling } from "./paid-limits";

export type Role = "owner" | "admin" | "member";
/** The roles a member row can have (the owner is company.user_id) */
export type MemberRole = Exclude<Role, "owner">;
export const MEMBER_ROLES: readonly MemberRole[] = ["admin", "member"];
export const isMemberRole = (v: unknown): v is MemberRole => v === "admin" || v === "member";
/** The roles an invite can have: "owner" is a handover (the owner only:
 *  accepting it makes them the owner and the inviter an admin, at once) */
export type InviteRole = MemberRole | "owner";
export const isInviteRole = (v: unknown): v is InviteRole => v === "owner" || isMemberRole(v);

/** People besides the owner, members and open invites together, on a free
 *  account (an abuse limit: seats are free) */
export const MEMBERS_MAX = 10;
/** The same once the company's owner has paid: an abuse ceiling, not
 *  unlimited, like the other paid limits on something shared (paidCeiling:
 *  ten times the free one). Each seat is a person with their own agent
 *  calling the platform, and an invite email. A company that stops paying
 *  keeps everyone; only new invites and joins wait until it is under the
 *  free limit again. */
export const MEMBERS_MAX_PAID = paidCeiling(MEMBERS_MAX, true);
/** The most people besides the owner, for a paid company or a free one */
export const membersMax = (paid: boolean): number => (paid ? MEMBERS_MAX_PAID : MEMBERS_MAX);
/** The company's limit now, by whether its owner has paid */
export const companyMembersMax = async (db: D1Database, companyId: string): Promise<number> => membersMax(await isPaidCompany(db, companyId));
export const INVITE_TTL_MS = 7 * 86400_000;
export const TRANSFER_TTL_MS = 7 * 86400_000;
/** The email of an invite by a link (invite-link.ts): for whoever opens it */
export const LINK_EMAIL = "";
/** Invites (and invite emails) per company and UTC day */
export const INVITES_PER_DAY = 20;
/** Invites per inviting person and UTC day, over all their companies (our
 *  sending domain: no spam through invites) */
export const INVITES_PER_USER_DAY = 30;
/** Transfer proposals per company and UTC day */
export const TRANSFERS_PER_DAY = 5;

const RANK: Record<Role, number> = { member: 1, admin: 2, owner: 3 };
/** role is at least need (null: no role at all) */
export const atLeast = (role: Role | null | undefined, need: Role): boolean => !!role && RANK[role] >= RANK[need];

/** The error of a query on a table of migration 0072 before it is applied. */
export const membersMissing = (e: unknown): boolean => /no such table: (main\.)?company_(member|invite|transfer)/i.test(String((e as Error)?.message ?? e));

/** A query that needs migration 0072, or the fallback without it. */
export async function withMembers<T>(run: () => Promise<T>, fallback: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (membersMissing(e)) return fallback();
    throw e;
  }
}

/** The user's role in the company now, or null (no company, no role). */
export async function roleOf(db: D1Database, companyId: string, userId: string): Promise<Role | null> {
  if (!companyId || !userId) return null;
  const c = await db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string }>();
  if (!c) return null;
  if (c.user_id === userId) return "owner";
  const m = await withMembers(
    () => db.prepare(`SELECT role FROM company_member WHERE company_id = ? AND user_id = ?`).bind(companyId, userId).first<{ role: string }>(),
    () => null
  );
  return isMemberRole(m?.role) ? m.role : null;
}

/** The role in the company now of the account with this verified email
 *  ("owner", "admin", "member"), or null: for apps (getUser's user.team,
 *  app-auth.ts /team), asked on each request. Only through the company's
 *  own rows (the owner and company_member, joined to "user" by id), so it
 *  reads at most the company's people. */
export async function roleByEmail(db: D1Database, companyId: string, email: string): Promise<Role | null> {
  const e = String(email || "").trim().toLowerCase();
  if (!companyId || !e) return null;
  const owner = await db
    .prepare(`SELECT 1 AS x FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ? AND lower(u.email) = ? AND u.emailVerified = 1`)
    .bind(companyId, e)
    .first<{ x: number }>();
  if (owner) return "owner";
  const m = await withMembers(
    () =>
      db
        .prepare(`SELECT m.role FROM company_member m JOIN "user" u ON u.id = m.user_id WHERE m.company_id = ? AND lower(u.email) = ? AND u.emailVerified = 1`)
        .bind(companyId, e)
        .first<{ role: string }>(),
    () => null
  );
  return isMemberRole(m?.role) ? m.role : null;
}

/** SQL: the role of user ?U in company c ("owner", the member row's, or
 *  NULL), and the condition that they have one. ?U is the placeholder. */
export const roleSql = (u: string) => `CASE WHEN c.user_id = ${u} THEN 'owner' ELSE (SELECT m.role FROM company_member m WHERE m.company_id = c.id AND m.user_id = ${u}) END`;
// (IN, not EXISTS: so a list of someone's companies uses the indexes of both, 0126 and 0072)
export const accessSql = (u: string) => `(c.user_id = ${u} OR c.id IN (SELECT m.company_id FROM company_member m WHERE m.user_id = ${u}))`;

/** The company row (columns of c) with the user's role, when they have at
 *  least `need`; null otherwise. */
export async function companyWithRole<T extends Record<string, unknown>>(db: D1Database, companyId: string, userId: string, need: Role, columns = "c.*"): Promise<(T & { role: Role }) | null> {
  if (!companyId || !userId) return null;
  const row = await withMembers(
    () => db.prepare(`SELECT ${columns}, ${roleSql("?2")} AS role FROM "company" c WHERE c.id = ?1 AND ${accessSql("?2")}`).bind(companyId, userId).first<T & { role: Role }>(),
    () => db.prepare(`SELECT ${columns}, 'owner' AS role FROM "company" c WHERE c.id = ?1 AND c.user_id = ?2`).bind(companyId, userId).first<T & { role: Role }>()
  );
  return row && atLeast(row.role, need) ? row : null;
}


/** The app whose live (production) code a call changes or runs, or null:
 *  promoteApp, deployApp with goLive, rollbackApp, and production runs of
 *  runAppScript, runAppCron and importAppData. */
export function liveCodeApp(name: string, args: Record<string, unknown>): string | null {
  const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  // app; name: before 10 December 2026 (mcp-tools.ts ARG_ALIASES)
  if (name === "promoteApp" || name === "rollbackApp") return s(args.app) ?? s(args.name);
  if (name === "deployApp") return args.goLive === true ? (s(args.app) ?? s(args.name)) : null;
  if (name === "runAppScript" || name === "runAppCron" || name === "importAppData") return (args.env ?? "production") === "production" ? s(args.app) : null;
  return null;
}

/** For someone who isn't the owner: why a call may not touch an app's live
 *  code, or null. An app the owner allowed a kind of live Stripe request
 *  (stripeRule; it then moves live money without a card) has live code only
 *  the owner changes or runs. Fails closed: a failed lookup refuses. */
export async function liveRuleBlock(db: D1Database, companyId: string, name: string, args: Record<string, unknown>): Promise<string | null> {
  const app = liveCodeApp(name, args);
  if (!app) return null;
  try {
    const rule = await db.prepare(`SELECT 1 AS x FROM stripe_app_rule WHERE company_id = ? AND app = ? AND revoked_at IS NULL LIMIT 1`).bind(companyId, app).first();
    if (!rule) return null;
  } catch {
    return `${name} on ${app}'s live version couldn't be checked against its live payment rules just now: try again, or ask the owner.`;
  }
  return `${app} may move live money on its own (a live Stripe rule the owner allowed), so only the owner changes or runs its live version. Ask the owner, or test it in preview.`;
}

/** What a role may do, in one line (switchCompany, whoami, the instructions). */
export const ROLE_NOTE: Record<Role, string> = {
  owner: "The owner: everything, also money (live payments, the plan, the wallet), deleting the company and handing it over.",
  admin: "An admin: the work, plus putting apps and the site live, the company's settings, domains, social accounts, deciding cards and members. Money, deleting and handing over are the owner's.",
  member: "A member: the work on previews (documents, apps deployed to preview, email, test payments, new secrets, proposing cards); the apps' use counts against the company's usage wallet up to its cap. Putting apps live or back (promoteApp, goLive, production scripts), settings, replacing secrets, members and deciding cards are for admins; money for the owner. A preview a member deploys runs without the company's secrets."
};

/** A call the caller's role doesn't allow: what to say (to the agent). */
export function roleRefusal(name: string, role: Role, need: Role, companyName: string): string {
  const who = need === "owner" ? "the owner" : "an admin or the owner";
  // Going live (tool-roles.ts): a member's work stops at the preview
  const live = role === "member" && GOING_LIVE.includes(name) ? " Your deploys go to the preview: test it there (testApp) and tell them it is ready." : "";
  return `${name} needs ${need === "owner" ? "the owner" : "an admin"} of "${companyName}": you work as ${role === "admin" ? "an admin" : "a member"}. Ask ${who} to do it.${live}`;
}
const GOING_LIVE = ["promoteApp", "rollbackApp", "deployApp", "runAppScript", "importAppData"];

// ---------- Members, invites, transfer: the data ----------

export interface MemberRow {
  user_id: string;
  email: string;
  name: string | null;
  role: Role;
  since: string;
}

/** Everyone in the company, the owner first. */
export async function companyPeople(db: D1Database, companyId: string): Promise<MemberRow[]> {
  const owner = await db
    .prepare(`SELECT c.user_id, u.email, u.name, c.created_at AS since FROM "company" c LEFT JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`)
    .bind(companyId)
    .first<{ user_id: string; email: string | null; name: string | null; since: string }>();
  if (!owner) return [];
  const others = await withMembers(
    async () =>
      (
        await db
          .prepare(`SELECT m.user_id, u.email, u.name, m.role, m.created_at AS since FROM company_member m LEFT JOIN "user" u ON u.id = m.user_id WHERE m.company_id = ? ORDER BY m.created_at`)
          .bind(companyId)
          .all<{ user_id: string; email: string | null; name: string | null; role: string; since: string }>()
      ).results ?? [],
    () => []
  );
  return [
    { user_id: owner.user_id, email: String(owner.email ?? ""), name: owner.name, role: "owner" as Role, since: owner.since },
    ...others.filter((m) => isMemberRole(m.role)).map((m) => ({ user_id: m.user_id, email: String(m.email ?? ""), name: m.name, role: m.role as Role, since: m.since }))
  ];
}

export interface InviteRow {
  id: string;
  email: string;
  role: InviteRole;
  invited_by: string;
  created_at: string;
  expires_at: number;
}

/** Open invites (not accepted, revoked or expired). */
export async function openInvites(db: D1Database, companyId: string, now = Date.now()): Promise<InviteRow[]> {
  return withMembers(
    async () =>
      (
        await db
          .prepare(`SELECT id, email, role, invited_by, created_at, expires_at FROM company_invite WHERE company_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at`)
          .bind(companyId, now)
          .all<InviteRow>()
      ).results ?? [],
    () => []
  );
}

/** SQL (one value): people besides the owner and open invites of company ?C, at time ?N. */
const SEATS_SQL = (c: string, n: string) =>
  `((SELECT COUNT(*) FROM company_member WHERE company_id = ${c}) + (SELECT COUNT(*) FROM company_invite WHERE company_id = ${c} AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ${n}))`;

/** SQL: an open owner invite (a handover) of company ?C at time ?N */
const OPEN_OWNER_INVITE_SQL = (c: string, n: string) =>
  `EXISTS (SELECT 1 FROM company_invite WHERE company_id = ${c} AND role = 'owner' AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ${n})`;

/** A new invite, only while the company has a free seat (one statement:
 *  two at once can't pass the limit; the limit is companyMembersMax unless
 *  `max` is given). The same email invited again replaces
 *  its open invite, but a member's or admin's invite never replaces an
 *  owner invite (it fails). An owner invite: only by the owner, and only
 *  while no other handover is open (an owner invite to someone else, a
 *  transfer). By a link (LINK_EMAIL): a member's only; each is its own, none
 *  replaces another. false: no seat, or one of those. */
export async function insertInvite(
  db: D1Database,
  v: { id: string; tokenHash: string; companyId: string; email: string; role: InviteRole; invitedBy: string },
  now = Date.now(),
  max?: number
): Promise<boolean> {
  if (v.email === LINK_EMAIL && v.role !== "member") return false;
  const seats = max ?? (await companyMembersMax(db, v.companyId));
  const [, ins] = await db.batch([
    db
      .prepare(`UPDATE company_invite SET revoked_at = ?1 WHERE company_id = ?2 AND email = ?3 AND ?3 != '' AND accepted_at IS NULL AND revoked_at IS NULL AND (role != 'owner' OR ?4 = 'owner')`)
      .bind(now, v.companyId, v.email, v.role),
    db
      .prepare(
        `INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE ${SEATS_SQL("?3", "?9")} < ?10
           AND NOT EXISTS (SELECT 1 FROM company_invite WHERE company_id = ?3 AND email = ?4 AND ?4 != '' AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?9)
           AND (?5 != 'owner' OR (EXISTS (SELECT 1 FROM "company" WHERE id = ?3 AND user_id = ?6)
             AND NOT ${OPEN_OWNER_INVITE_SQL("?3", "?9")} AND NOT EXISTS (SELECT 1 FROM company_transfer WHERE company_id = ?3 AND expires_at > ?9)))`
      )
      .bind(v.id, v.tokenHash, v.companyId, v.email, v.role, v.invitedBy, new Date(now).toISOString(), now + INVITE_TTL_MS, now, seats)
  ]);
  return Number(ins?.meta?.changes) > 0;
}

/** A transfer proposal (members transfer), only while no owner invite is
 *  open; it replaces the company's open transfer. false: an owner invite is
 *  open. */
export async function insertTransfer(db: D1Database, v: { companyId: string; tokenHash: string; fromUser: string; toUser: string }, now = Date.now()): Promise<boolean> {
  const r = await db
    .prepare(
      `INSERT OR REPLACE INTO company_transfer (company_id, token_hash, from_user, to_user, created_at, expires_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE NOT ${OPEN_OWNER_INVITE_SQL("?1", "?7")}`
    )
    .bind(v.companyId, v.tokenHash, v.fromUser, v.toUser, new Date(now).toISOString(), now + TRANSFER_TTL_MS, now)
    .run();
  return Number(r?.meta?.changes) > 0;
}

/** The company's open handover, if any: an owner invite (to an email) or
 *  a transfer (to someone in the team). One at a time (insertInvite,
 *  insertTransfer). */
export async function openHandover(
  db: D1Database,
  companyId: string,
  now = Date.now()
): Promise<{ kind: "invite"; email: string; expiresAt: number } | { kind: "transfer"; toUser: string; expiresAt: number } | null> {
  const inv = (await openInvites(db, companyId, now)).find((i) => i.role === "owner");
  if (inv) return { kind: "invite", email: inv.email, expiresAt: inv.expires_at };
  const t = await openTransfer(db, companyId, now);
  return t ? { kind: "transfer", toUser: t.to_user, expiresAt: t.expires_at } : null;
}

/** Withdraw the company's open handover, an owner invite or a transfer
 *  (members cancelTransfer, or revoke with its email). true: there was one. */
export async function cancelHandover(db: D1Database, companyId: string, now = Date.now()): Promise<boolean> {
  const [inv, t] = await db.batch([
    db.prepare(`UPDATE company_invite SET revoked_at = ?2 WHERE company_id = ?1 AND role = 'owner' AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?2`).bind(companyId, now),
    db.prepare(`DELETE FROM company_transfer WHERE company_id = ?1 AND expires_at > ?2`).bind(companyId, now)
  ]);
  return Number(inv?.meta?.changes) + Number(t?.meta?.changes) > 0;
}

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

/** Withdraw the open invite links this person made: they no longer manage the
 *  team, and a link must not work again when they do. userId null: everyone's
 *  (someone was removed, and may have one: under another address it would let
 *  them in again; a handover does the same: handover.ts). */
export const closeLinksOf = (db: D1Database, companyId: string, userId: string | null, now = Date.now()): D1PreparedStatement =>
  db.prepare(`UPDATE company_invite SET revoked_at = ?3 WHERE company_id = ?1 AND (?2 IS NULL OR invited_by = ?2) AND email = '' AND accepted_at IS NULL AND revoked_at IS NULL`).bind(companyId, userId, now);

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

/** Remove someone (not the owner). The open transfer to them and the invite
 *  links they made go too (allLinks: every open one of the company). true:
 *  they were a member. */
export async function deleteMember(db: D1Database, companyId: string, userId: string, allLinks = false): Promise<boolean> {
  const [gone] = await db.batch([
    db.prepare(`DELETE FROM company_member WHERE company_id = ? AND user_id = ?`).bind(companyId, userId),
    db.prepare(`DELETE FROM company_transfer WHERE company_id = ? AND to_user = ?`).bind(companyId, userId),
    closeLinksOf(db, companyId, allLinks ? null : userId)
  ]);
  return Number(gone?.meta?.changes) > 0;
}

/** A company is deleted: its members, invites and transfer go. */
export async function forgetMembers(db: D1Database, companyId: string): Promise<void> {
  await withMembers(
    () =>
      db.batch([
        db.prepare(`DELETE FROM company_member WHERE company_id = ?`).bind(companyId),
        db.prepare(`DELETE FROM company_invite WHERE company_id = ?`).bind(companyId),
        db.prepare(`DELETE FROM company_transfer WHERE company_id = ?`).bind(companyId)
      ]),
    () => []
  );
}

export interface TransferRow {
  company_id: string;
  from_user: string;
  to_user: string;
  created_at: string;
  expires_at: number;
}

/** The company's open transfer, or null. */
export async function openTransfer(db: D1Database, companyId: string, now = Date.now()): Promise<TransferRow | null> {
  return withMembers(
    () => db.prepare(`SELECT company_id, from_user, to_user, created_at, expires_at FROM company_transfer WHERE company_id = ? AND expires_at > ?`).bind(companyId, now).first<TransferRow>(),
    () => null
  );
}
