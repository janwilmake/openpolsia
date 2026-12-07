// Members, roles and who may do what (multiplayer v1, step 1: ROADMAP.md
// "Multiplayer"; the members tool and its pages: src/mcp/mcp-members.ts).
//
// A company has one owner (company.user_id: the plan's slot, billing, the
// wallet, live payments, the Stripe account in their name) and up to
// MEMBERS_MAX others in company_member (migration 0072), each "admin" or
// "member". Seats are free; billing stays with the owner. A person joins by
// an emailed invite they accept signed in with the Google account of that
// email; their own agent then sees the company in listCompanies.
//
// One permission check: roleOf (the caller's role now, on every request)
// and toolRole (the least role a tool call needs). Owner > admin > member.
// - member: the work. Documents, apps (deploy, test, put live, roll back),
//   repos, files, mail, cards proposed, Stripe in test mode and live reads,
//   new secrets added by link, the trash. Said plainly (terms, /docs): a
//   member changes the live site and apps, their checkout links included,
//   and their apps' use spends the owner's usage wallet up to the
//   company's cap. Not: replacing an existing secret (admin), nor the live
//   code of an app the owner let move live money on its own (stripeRule:
//   liveRuleBlock, the owner).
// - admin: also the company's settings and who is in it: members (invite
//   members, remove members), name and slug, domains and email domains,
//   secrets deleted, social accounts, routine triggers, deciding cards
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
// A tool not in TOOL_ROLES needs the owner (fail closed); a check suite
// keeps every tool in it.
//
// Until migration 0072 is applied, every query here falls back to the
// owner alone (membersMissing): nothing breaks, teams just aren't on.
import { NEW_COMPANY_ACTIVE_SQL } from "./plan";

export type Role = "owner" | "admin" | "member";
/** The roles a member row can have (the owner is company.user_id) */
export type MemberRole = Exclude<Role, "owner">;
export const MEMBER_ROLES: readonly MemberRole[] = ["admin", "member"];
export const isMemberRole = (v: unknown): v is MemberRole => v === "admin" || v === "member";

/** People besides the owner, members and open invites together (an abuse
 *  limit: seats are free for now) */
export const MEMBERS_MAX = 10;
export const INVITE_TTL_MS = 7 * 86400_000;
export const TRANSFER_TTL_MS = 7 * 86400_000;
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

/** SQL: the role of user ?U in company c ("owner", the member row's, or
 *  NULL), and the condition that they have one. ?U is the placeholder. */
export const roleSql = (u: string) => `CASE WHEN c.user_id = ${u} THEN 'owner' ELSE (SELECT m.role FROM company_member m WHERE m.company_id = c.id AND m.user_id = ${u}) END`;
export const accessSql = (u: string) => `(c.user_id = ${u} OR EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = c.id AND m.user_id = ${u}))`;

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

// ---------- The permission matrix ----------

/** "self": the caller's own account (listCompanies, billing, the wallet,
 *  connections), no company role; a company it names must be theirs (the
 *  account tools check). Every other tool: the least role on the company
 *  it works on. */
export type Need = Role | "self";

export const TOOL_ROLES: Record<string, Need> = {
  // The caller's own account (mcp-account.ts). activateCompany and
  // deleteCompany take only companies the caller owns; members checks its
  // actions itself
  listCompanies: "self",
  switchCompany: "self",
  createCompany: "self",
  activateCompany: "self",
  billing: "self",
  listConnections: "self",
  revokeConnection: "self",
  deleteCompany: "self",
  wallet: "self",
  topUpLink: "self",
  setWalletCap: "self",
  autoRecharge: "self",
  members: "member",
  // Reads
  whoami: "member",
  readFile: "member",
  listApps: "member",
  appLogs: "member",
  appEmailLog: "member",
  appUsage: "member",
  appScriptRuns: "member",
  queryAppDb: "member",
  testApp: "member",
  testAppWrite: "member",
  screenshotPage: "member",
  getAnalytics: "member",
  shareLinks: "member",
  listTasks: "member",
  listCards: "member",
  repoHistory: "member",
  repoCloneLink: "member",
  stripeStatus: "member",
  stripeEvents: "member",
  stripeRead: "member",
  listSecrets: "member",
  listTrash: "member",
  listRepos: "member",
  domainSteps: "member",
  checkDomain: "member",
  mailDomainStatus: "member",
  listMailRoutes: "member",
  listFiles: "member",
  fileLink: "member",
  listRoutineTriggers: "member",
  listSocialAccounts: "member",
  listPosts: "member",
  listSubscribers: "member",
  listMail: "member",
  readMail: "member",
  businessFit: "member",
  overview: "member",
  pendingApprovals: "member",
  // The work
  uploadLink: "member",
  uploadFiles: "member",
  writeFile: "member",
  deployApp: "member",
  promoteApp: "member",
  rollbackApp: "member",
  runAppScript: "member",
  runAppCron: "member",
  createRepo: "member",
  commitFolder: "member",
  restoreFromRepo: "member",
  deleteApp: "member",
  deleteDocuments: "member",
  restoreFromTrash: "member",
  copyFile: "member",
  deleteFile: "member",
  stripeTestEvent: "member",
  proposeCard: "member",
  sendMail: "member",
  draftReply: "member",
  markNoReply: "member",
  sendMessage: "member",
  sendWeeklyUpdate: "member",
  draftNewsletter: "member",
  sendToList: "member",
  uploadSecretLink: "member",
  // The company's settings, its name in public, who is in it
  decideCard: "admin",
  deleteSecret: "admin",
  assignDomain: "admin",
  updateCompany: "admin",
  setAppEnabled: "admin",
  setupDomain: "admin",
  removeDomain: "admin",
  setupMailDomain: "admin",
  removeMailDomain: "admin",
  setMailRoute: "admin",
  removeMailRoute: "admin",
  restoreAppDb: "admin",
  deleteRepo: "admin",
  deleteSignups: "admin",
  stripeBranding: "admin",
  setRoutineTrigger: "admin",
  deleteRoutineTrigger: "admin",
  testRoutineTrigger: "admin",
  connectSocial: "admin",
  inviteSocial: "admin",
  disconnectSocial: "admin",
  deletePost: "admin",
  reschedulePost: "admin",
  // Money (stripeWrite and stripeRule: by what the call does, toolRole;
  // these are their least-safe answers)
  setupPayments: "owner",
  stripeWrite: "owner",
  stripeRule: "owner"
};

/** The least role one call needs: by tool, and for two tools by what it
 *  does (stripeWrite live and stripeRule allow move live money: the owner;
 *  test mode and revoking a rule don't). Unknown: the owner. */
export function toolRole(name: string, args: Record<string, unknown> = {}): Need {
  if (name === "stripeWrite") return args.mode === "test" ? "member" : "owner";
  if (name === "stripeRule") return args.action === "revoke" ? "admin" : "owner";
  // The company's details (company-identity.ts) are often the owner's own
  // name, phone and address, and the registrant of domains they buy
  if (name === "updateCompany" && (args.identity !== undefined || args.clearIdentity !== undefined)) return "owner";
  return Object.prototype.hasOwnProperty.call(TOOL_ROLES, name) ? TOOL_ROLES[name] : "owner";
}

/** The app whose live (production) code a call changes or runs, or null:
 *  promoteApp, deployApp with goLive, rollbackApp, and production runs of
 *  runAppScript and runAppCron. */
export function liveCodeApp(name: string, args: Record<string, unknown>): string | null {
  const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  if (name === "promoteApp" || name === "rollbackApp") return s(args.name);
  if (name === "deployApp") return args.goLive === true ? s(args.name) : null;
  if (name === "runAppScript" || name === "runAppCron") return (args.env ?? "production") === "production" ? s(args.app) : null;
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
  admin: "An admin: the work, plus the company's settings, domains, social accounts, deciding cards and members. Money, deleting and handing over are the owner's.",
  member: "A member: the work (documents, apps and the live site with its checkout links, email, test payments, new secrets, proposing cards); the apps' use counts against the company's usage wallet up to its cap. Settings, replacing secrets, members and deciding cards are for admins; money for the owner."
};

/** A call the caller's role doesn't allow: what to say (to the agent). */
export function roleRefusal(name: string, role: Role, need: Role, companyName: string): string {
  const who = need === "owner" ? "the owner" : "an admin or the owner";
  return `${name} needs ${need === "owner" ? "the owner" : "an admin"} of "${companyName}": you work as ${role === "admin" ? "an admin" : "a member"}. Ask ${who} to do it.`;
}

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
  role: MemberRole;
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

/** A new invite, only while the company has a free seat (one statement:
 *  two at once can't pass the limit). The same email invited again replaces
 *  its open invite. null: no seat. */
export async function insertInvite(
  db: D1Database,
  v: { id: string; tokenHash: string; companyId: string; email: string; role: MemberRole; invitedBy: string },
  now = Date.now()
): Promise<boolean> {
  const [, ins] = await db.batch([
    db.prepare(`UPDATE company_invite SET revoked_at = ?1 WHERE company_id = ?2 AND email = ?3 AND accepted_at IS NULL AND revoked_at IS NULL`).bind(now, v.companyId, v.email),
    db
      .prepare(
        `INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE ${SEATS_SQL("?3", "?9")} < ?10`
      )
      .bind(v.id, v.tokenHash, v.companyId, v.email, v.role, v.invitedBy, new Date(now).toISOString(), now + INVITE_TTL_MS, now, MEMBERS_MAX)
  ]);
  return Number(ins?.meta?.changes) > 0;
}

/** Accept an invite, once, for this signed-in user (their email must be
 *  the invite's and verified; the inviter must still be the owner, or an
 *  admin for a member's invite; a seat is
 *  counted again without this invite). true: they are in now. */
export async function acceptInvite(db: D1Database, tokenHash: string, user: { id: string }, now = Date.now()): Promise<boolean> {
  const at = new Date(now).toISOString();
  // This acceptance (by this user, at this time) went through
  const ours = `EXISTS (SELECT 1 FROM company_invite WHERE token_hash = ?1 AND accepted_by = ?2 AND accepted_at = ?3)`;
  const [took] = await db.batch([
    db
      .prepare(
        `UPDATE company_invite SET accepted_at = ?3, accepted_by = ?2
          WHERE token_hash = ?1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?3
            AND lower(email) = (SELECT lower(email) FROM "user" WHERE id = ?2 AND emailVerified = 1)
            AND EXISTS (SELECT 1 FROM "company" c WHERE c.id = company_invite.company_id AND c.user_id != ?2
              AND (c.user_id = company_invite.invited_by
                OR (company_invite.role = 'member' AND EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = c.id AND m.user_id = company_invite.invited_by AND m.role = 'admin'))))
            AND NOT EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = company_invite.company_id AND m.user_id = ?2)
            AND (SELECT COUNT(*) FROM company_member m WHERE m.company_id = company_invite.company_id) < ?4`
      )
      .bind(tokenHash, user.id, now, MEMBERS_MAX),
    db
      .prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) SELECT company_id, ?2, role, invited_by, ?5 FROM company_invite WHERE token_hash = ?1 AND ${ours}`)
      .bind(tokenHash, user.id, now, null, at)
  ]);
  return Number(took?.meta?.changes) > 0;
}

/** Remove someone (not the owner). The open transfer to them goes too.
 *  true: they were a member. */
export async function deleteMember(db: D1Database, companyId: string, userId: string): Promise<boolean> {
  const [gone] = await db.batch([
    db.prepare(`DELETE FROM company_member WHERE company_id = ? AND user_id = ?`).bind(companyId, userId),
    db.prepare(`DELETE FROM company_transfer WHERE company_id = ? AND to_user = ?`).bind(companyId, userId)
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

/** SQL: live payments are set up for company ?2 (the Stripe account is the
 *  owner's identity: Stripe verified them; it never moves). */
const LIVE_STRIPE_SQL = `EXISTS (SELECT 1 FROM stripe_account WHERE company_id = ?2 AND mode = 'live' AND (details_submitted = 1 OR charges_enabled = 1))`;
/** SQL: company ?2 has a real domain bought here (the owner is its
 *  registrant and their card pays renewals; the Registrar's sandbox doesn't
 *  count) */
const BOUGHT_DOMAIN_SQL = `EXISTS (SELECT 1 FROM domain_registration WHERE company_id = ?2 AND sandbox = 0 AND state IN ('checkout', 'paid', 'registering', 'registered'))`;

/** What stops a transfer now, in words for the owner; [] when nothing. The
 *  same conditions are in completeTransfer's UPDATE (the page's check can't
 *  be raced). Fails closed: a query that fails is a blocker too. */
export async function transferBlockers(db: D1Database, companyId: string): Promise<string[]> {
  const out: string[] = [];
  try {
    const live = await db.prepare(`SELECT ${LIVE_STRIPE_SQL} AS x`).bind(null, companyId).first<{ x: number }>();
    if (live?.x) {
      out.push("Live payments are set up in the owner's name (Stripe verified them). A Stripe account can't change hands, and payments, refunds and payouts of it stay theirs: ask support to disconnect it first. Hand over before setupPayments next time.");
    }
    const { results } = await db
      .prepare(`SELECT domain FROM domain_registration WHERE company_id = ? AND sandbox = 0 AND state IN ('checkout', 'paid', 'registering', 'registered')`)
      .bind(companyId)
      .all<{ domain: string }>();
    for (const d of results ?? []) out.push(`${d.domain} was bought here: the owner is its registrant and their card pays its renewals. Moving it is a registrar transfer: ask support first.`);
  } catch (e) {
    console.error("transfer blockers not read", String((e as Error)?.message || e).slice(0, 160));
    return ["We couldn't check the company's live payments and domains just now. Try again in a minute."];
  }
  return out;
}

/** SQL: the company is on its owner's paid plan now (subscribed, active). */
const PAID_NOW_SQL = `EXISTS (SELECT 1 FROM "company" c JOIN user_billing b ON b.user_id = c.user_id WHERE c.id = ?2 AND c.active = 1 AND b.subscription_status = 'active')`;

/** Whether the company is on its owner's paid plan now, and whether the
 *  new owner's plan has a free slot for it (NEW_COMPANY_ACTIVE_SQL: 1). */
export async function transferPlan(db: D1Database, companyId: string, toUser: string): Promise<{ paidNow: boolean; slot: boolean; subscribed: boolean }> {
  const r = await db
    .prepare(
      `SELECT ${PAID_NOW_SQL} AS paid, ${NEW_COMPANY_ACTIVE_SQL} AS slot, (SELECT subscription_status FROM user_billing WHERE user_id = ?1) AS status`
    )
    .bind(toUser, companyId)
    .first<{ paid: number; slot: number | null; status: string | null }>()
    .catch(() => null);
  return { paidNow: !!r?.paid, slot: r?.slot === 1, subscribed: r?.status === "active" };
}

/**
 * Complete a transfer, once: true when this call did it. One D1 batch (a
 * transaction), each step only where this very transfer happened:
 * - the company's owner becomes the new one, only while nothing blocks it
 *   (no live payments set up, no real domain bought here: the same as
 *   transferBlockers, checked in the same statement); active as a new
 *   company of theirs would be (plan.ts): a company on the old owner's paid
 *   plan moves only into a free slot of the new owner's (else nothing
 *   happens: the page sends them to billing first), any other at once;
 * - the new owner's member row goes, the old owner becomes an admin;
 * - the company's saved details (company-identity.ts: usually the old
 *   owner's own name, phone and address) go;
 * - a live Stripe onboarding never finished (in the old owner's name) goes,
 *   so the new owner verifies in their own;
 * - the transfer row goes.
 * The caller does the rest (the DO, the wallet: mcp-members.ts).
 */
export async function completeTransfer(db: D1Database, companyId: string, tokenHash: string, toUser: string, now = Date.now()): Promise<{ fromUser: string } | null> {
  const t = await db
    .prepare(`SELECT from_user, to_user FROM company_transfer WHERE company_id = ? AND token_hash = ? AND expires_at > ?`)
    .bind(companyId, tokenHash, now)
    .first<{ from_user: string; to_user: string }>();
  if (!t || t.to_user !== toUser) return null;
  const at = new Date(now).toISOString();
  // ?1 new owner, ?2 company, ?3 now (ISO), ?4 old owner, ?5 token hash
  const pending = `EXISTS (SELECT 1 FROM company_transfer WHERE company_id = ?2 AND token_hash = ?5 AND to_user = ?1 AND from_user = ?4)`;
  const moved = `EXISTS (SELECT 1 FROM "company" WHERE id = ?2 AND user_id = ?1)`;
  const bind = (sql: string) => db.prepare(sql).bind(toUser, companyId, at, t.from_user, tokenHash);
  const [took] = await db.batch([
    bind(
      `UPDATE "company" SET user_id = ?1, active = ${NEW_COMPANY_ACTIVE_SQL}, activated_at = CASE WHEN ${NEW_COMPANY_ACTIVE_SQL} = 1 THEN ?3 END
        WHERE id = ?2 AND user_id = ?4 AND ${pending}
          AND EXISTS (SELECT 1 FROM company_member WHERE company_id = ?2 AND user_id = ?1)
          AND (NOT ${PAID_NOW_SQL} OR ${NEW_COMPANY_ACTIVE_SQL} = 1)
          AND NOT ${LIVE_STRIPE_SQL} AND NOT ${BOUGHT_DOMAIN_SQL}`
    ),
    bind(`DELETE FROM company_member WHERE company_id = ?2 AND user_id = ?1 AND ${moved} AND ${pending}`),
    bind(`INSERT OR REPLACE INTO company_member (company_id, user_id, role, invited_by, created_at) SELECT ?2, ?4, 'admin', ?1, ?3 WHERE ${moved} AND ${pending}`),
    bind(`DELETE FROM company_identity WHERE company_id = ?2 AND ${moved} AND ${pending}`),
    bind(`DELETE FROM stripe_account WHERE company_id = ?2 AND mode = 'live' AND details_submitted = 0 AND charges_enabled = 0 AND ${moved} AND ${pending}`),
    bind(`DELETE FROM stripe_account_attempt WHERE company_id = ?2 AND mode = 'live' AND ${moved} AND ${pending}`),
    bind(`DELETE FROM company_transfer WHERE company_id = ?2 AND token_hash = ?5 AND ${moved}`)
  ]);
  return Number(took?.meta?.changes) > 0 ? { fromUser: t.from_user } : null;
}
