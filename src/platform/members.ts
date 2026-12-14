// Members, roles and who may do what (multiplayer v1, step 1: research/multiplayer-and-team.md §2;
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
// makes them the owner and the inviter an admin at once (handOver, below,
// the same as accepting a transfer to someone in the team already).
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
import { refusedBySharing, sharingBlocker } from "../capabilities/payments/stripe-sharing";
import { isPaidCompany, paidCeiling } from "./paid-limits";
import { forgetCompanyIdeas } from "./ideas/forget";

export type Role = "owner" | "admin" | "member";
/** The roles a member row can have (the owner is company.user_id) */
export type MemberRole = Exclude<Role, "owner">;
export const MEMBER_ROLES: readonly MemberRole[] = ["admin", "member"];
export const isMemberRole = (v: unknown): v is MemberRole => v === "admin" || v === "member";
/** The roles an invite can have: "owner" is a handover (the owner only:
 *  accepting it makes them the owner and the inviter an admin, at once) */
export type InviteRole = MemberRole | "owner";
export const isInviteRole = (v: unknown): v is InviteRole => v === "owner" || isMemberRole(v);

/** The account Jan joins companies with to build their first version
 *  (start-build.ts), and the dashboard's button that removes it */
export const BUILDER_EMAIL = "jan@firmkit.ai";
export const REMOVE_BUILDER_PATH = "/api/builder/remove";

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
  connectionToken: "self",
  deleteCompany: "self",
  exportAccount: "self",
  confirmAction: "self",
  listInvites: "self",
  deleteAccount: "self",
  wallet: "self",
  topUpLink: "self",
  setWalletCap: "self",
  autoRecharge: "self",
  members: "member",
  // Only the domains of companies the caller owns (mcp-domains.ts)
  domains: "self",
  // Only between companies the caller owns (mcp-move.ts)
  move: "self",
  // The caller's own intro, whatever company they work on
  founderIntro: "self",
  saveFounderIntro: "self",
  // The daily ideas, only of companies the caller owns (ideas/)
  dailyIdeas: "self",
  sendIdeas: "self",
  startIdea: "self",
  setDailyIdeas: "self",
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
  // The app's own allowed() decides what the person may do there
  callApp: "member",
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
  // The social inbox (social/inbox.ts): reading, and an answer that is only a card
  socialInbox: "member",
  replySocial: "member",
  listSubscribers: "member",
  listMail: "member",
  readMail: "member",
  businessFit: "member",
  readSkill: "member",
  overview: "member",
  // The company log (log.ts): what the team meant, did and how it went
  companyLog: "member",
  pendingApprovals: "member",
  // The work
  uploadLink: "member",
  uploadFiles: "member",
  saveFile: "member",
  writeFile: "member",
  editFile: "member",
  bash: "member",
  bashWrite: "member",
  deployApp: "member",
  promoteApp: "member",
  rollbackApp: "member",
  runAppScript: "member",
  runAppCron: "member",
  importAppData: "member",
  createRepo: "member",
  commitFolder: "member",
  restoreFromRepo: "member",
  importRepo: "member",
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
  sendWeeklyUpdate: "member",
  draftNewsletter: "member",
  sendToList: "member",
  uploadSecretLink: "member",
  // The company's settings, its name in public, who is in it
  decideCard: "admin",
  deleteSecret: "admin",
  moveSecret: "admin",
  assignDomain: "admin",
  updateCompany: "admin",
  setAppEnabled: "admin",
  setupDomain: "admin",
  removeDomain: "admin",
  setupMailDomain: "admin",
  removeMailDomain: "admin",
  setMailRoute: "admin",
  removeMailRoute: "admin",
  setReplyCopy: "admin",
  restoreAppDb: "admin",
  deleteRepo: "admin",
  // Its token can force-push and delete branches
  repoPushLink: "admin",
  // The Public switch on the repo page is the admins' too
  setRepoPublic: "admin",
  deleteSignups: "admin",
  stripeBranding: "admin",
  setRoutineTrigger: "admin",
  deleteRoutineTrigger: "admin",
  testRoutineTrigger: "admin",
  connectSocial: "admin",
  // The location after a Google sign-in (social-connect.ts): only the founder whose sign-in it was, the owner
  pickSocialAccount: "admin",
  connectUnipile: "admin",
  inviteSocial: "admin",
  // Its businesses are checked in the tool (owned, or named and run as an admin)
  socialLink: "admin",
  disconnectSocial: "admin",
  deletePost: "admin",
  reschedulePost: "admin",
  // Money (stripeWrite and stripeRule: by what the call does, toolRole;
  // these are their least-safe answers)
  setupPayments: "owner",
  stripeWrite: "owner",
  stripeRule: "owner",
  // Phone (phone-tools.ts): the wallet pays, and the paperwork holds the
  // business's and its representative's details; reads by toolRole
  phone: "owner",
  phoneNumber: "owner",
  phoneCompliance: "owner",
  // Ads (ads-tools.ts): the wallet pays; reads by toolRole
  ads: "owner",
  adCampaign: "owner",
  adBalance: "owner"
};

/** updateCompany's context arguments (company-context.ts) */
const CONTEXT_ARGS = ["oneLiner", "stage", "kpis", "source"];

/** The least role one call needs: by tool, and for two tools by what it
 *  does (stripeWrite live and stripeRule allow move live money: the owner;
 *  test mode and revoking a rule don't). Unknown: the owner. */
export function toolRole(name: string, args: Record<string, unknown> = {}): Need {
  if (name === "stripeWrite") return args.mode === "test" ? "member" : "owner";
  if (name === "stripeRule") return args.action === "revoke" ? "admin" : "owner";
  // Phone: looking is for members; buying, turning on, caps and paperwork the owner's
  if (name === "phone") return args.action === undefined || args.action === "status" || args.action === "whatsapp" || args.action === "templates" ? "member" : "owner";
  if (name === "phoneNumber") return args.action === "search" ? "member" : "owner";
  if (name === "phoneCompliance") return args.action === "requirements" ? "member" : "owner";
  // Ads: looking and drafting are for members, pausing and stopping for admins; proposing, launching and resuming (money) the owner's
  if (name === "ads") return args.action === undefined || args.action === "status" || args.action === "report" ? "member" : args.action === "pause" || args.action === "stop" ? "admin" : "owner";
  if (name === "adCampaign") return args.action === "draft" || args.action === "discard" ? "member" : "owner";
  // The company's details (company-identity.ts) are often the owner's own
  // name, phone and address, and the registrant of domains they buy
  if (name === "updateCompany" && (args.identity !== undefined || args.clearIdentity !== undefined)) return "owner";
  // Account secrets are the owner's own, for every company they own
  // (secrets.ts): setting, deleting, moving them in or out, letting them
  // reach this company
  const account = (v: unknown) => String(v ?? "").trim().toLowerCase() === "account";
  if ((name === "uploadSecretLink" || name === "deleteSecret") && account(args.level)) return "owner";
  if (name === "moveSecret" && (account(args.from) || account(args.to))) return "owner";
  if (name === "updateCompany" && args.accountSecrets !== undefined) return "owner";
  // Where the company shows on the caller's own dashboard (company-tree.ts):
  // theirs alone, so any member
  if (name === "updateCompany" && args.parent !== undefined && Object.keys(args).every((k) => k === "parent")) return "member";
  // What the company is, its stage and KPIs (company-context.ts): knowledge
  // anyone in the team may keep up to date
  if (name === "updateCompany" && Object.keys(args).length && Object.keys(args).every((k) => CONTEXT_ARGS.includes(k))) return "member";
  return Object.prototype.hasOwnProperty.call(TOOL_ROLES, name) ? TOOL_ROLES[name] : "owner";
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
 *  transfer). false: no seat, or one of those. */
export async function insertInvite(
  db: D1Database,
  v: { id: string; tokenHash: string; companyId: string; email: string; role: InviteRole; invitedBy: string },
  now = Date.now(),
  max?: number
): Promise<boolean> {
  const seats = max ?? (await companyMembersMax(db, v.companyId));
  const [, ins] = await db.batch([
    db
      .prepare(`UPDATE company_invite SET revoked_at = ?1 WHERE company_id = ?2 AND email = ?3 AND accepted_at IS NULL AND revoked_at IS NULL AND (role != 'owner' OR ?4 = 'owner')`)
      .bind(now, v.companyId, v.email, v.role),
    db
      .prepare(
        `INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE ${SEATS_SQL("?3", "?9")} < ?10
           AND NOT EXISTS (SELECT 1 FROM company_invite WHERE company_id = ?3 AND email = ?4 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?9)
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
 *  the invite's and verified; the inviter must still be the owner, or an
 *  admin for a member's invite; a seat is
 *  counted again without this invite, against companyMembersMax now).
 *  true: they are in now. */
export async function acceptInvite(db: D1Database, tokenHash: string, user: { id: string }, now = Date.now()): Promise<boolean> {
  const at = new Date(now).toISOString();
  const inv = await db.prepare(`SELECT company_id FROM company_invite WHERE token_hash = ?`).bind(tokenHash).first<{ company_id: string }>();
  if (!inv) return false;
  const seats = await companyMembersMax(db, inv.company_id);
  // This acceptance (by this user, at this time) went through
  const ours = `EXISTS (SELECT 1 FROM company_invite WHERE token_hash = ?1 AND accepted_by = ?2 AND accepted_at = ?3)`;
  const batch = [
    db
      .prepare(
        `UPDATE company_invite SET accepted_at = ?3, accepted_by = ?2
          WHERE token_hash = ?1 AND role IN ('admin', 'member') AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?3
            AND lower(email) = (SELECT lower(email) FROM "user" WHERE id = ?2 AND emailVerified = 1)
            AND EXISTS (SELECT 1 FROM "company" c WHERE c.id = company_invite.company_id AND c.user_id != ?2
              AND (c.user_id = company_invite.invited_by
                OR (company_invite.role = 'member' AND EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = c.id AND m.user_id = company_invite.invited_by AND m.role = 'admin'))))
            AND NOT EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = company_invite.company_id AND m.user_id = ?2)
            AND (SELECT COUNT(*) FROM company_member m WHERE m.company_id = company_invite.company_id) < ?4`
      )
      .bind(tokenHash, user.id, now, seats),
    db
      .prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) SELECT company_id, ?2, role, invited_by, ?5 FROM company_invite WHERE token_hash = ?1 AND ${ours}`)
      .bind(tokenHash, user.id, now, null, at)
  ];
  // Its owner started selling through their own Stripe account just now
  // (migration 0115's trigger): nobody joined
  const [took] = await db.batch(batch).catch((e) => {
    if (refusedBySharing(e)) return [];
    throw e;
  });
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

// What a transfer may take along (the agency model, Jan, 8 Dec 2026:
// migration 0073). A live Stripe account and a domain's registrant are a
// person's identity and never change hands. Set up in the client's name from
// day 1 (setupPayments for: stripe-client-setup.ts; the purchase page's
// registrant choice: domain-sales.ts), they move with the company to that
// client: the new owner's verified Google email must be the one Stripe's
// link went to (onboarded_by_email) and the domain's registrant_email. In
// the maker's name they still block. Nothing changes at Stripe or the
// registrar; a domain's renewals then wait for the new owner's card.

/** SQL: the verified email of the new owner ?1 (lowercase), or NULL. */
const TO_EMAIL_SQL = `(SELECT lower(email) FROM "user" WHERE id = ?1 AND emailVerified = 1)`;
/** SQL: live payments of company ?2 that the new owner ?1 can't take: set
 *  up (Stripe verified someone) and not through the link to ?1's email. */
const LIVE_STRIPE_SQL = `EXISTS (SELECT 1 FROM stripe_account WHERE company_id = ?2 AND mode = 'live' AND (details_submitted = 1 OR charges_enabled = 1) AND NOT COALESCE(lower(onboarded_by_email) = ${TO_EMAIL_SQL}, 0))`;
/** SQL: a real domain of company ?2 bought here that the new owner ?1
 *  can't take (the Registrar's sandbox doesn't count): any but a registered
 *  one with ?1's email as its registrant. */
const BOUGHT_DOMAIN_SQL = `EXISTS (SELECT 1 FROM domain_registration WHERE company_id = ?2 AND sandbox = 0 AND state IN ('checkout', 'paid', 'registering', 'registered') AND NOT (state = 'registered' AND COALESCE(lower(registrant_email) = ${TO_EMAIL_SQL}, 0)))`;
/** The same before migration 0073 (no client columns): any of them blocks. */
const LEGACY_LIVE_STRIPE_SQL = `EXISTS (SELECT 1 FROM stripe_account WHERE company_id = ?2 AND mode = 'live' AND (details_submitted = 1 OR charges_enabled = 1))`;
const LEGACY_BOUGHT_DOMAIN_SQL = `EXISTS (SELECT 1 FROM domain_registration WHERE company_id = ?2 AND sandbox = 0 AND state IN ('checkout', 'paid', 'registering', 'registered'))`;
/** A query on migration 0073's columns before it is applied. */
const clientMissing = (e: unknown) => /no such (column|table): .*(onboarded_by|onboarding_for|registrant_email|handed_over|stripe_setup_link)/i.test(String((e as Error)?.message ?? e));

/** What stops a handover to toUser now (null: not known yet; then only
 *  what blocks anyone), in words for the owner; [] when nothing. An owner
 *  invite to someone without an account yet: toEmail, the invite's (they
 *  accept only signed in with Google as that email). The same conditions
 *  are in handOver's UPDATE (the page's check can't be raced). Fails
 *  closed: a query that fails is a blocker too. */
export async function transferBlockers(db: D1Database, companyId: string, toUser: string | null = null, inviteEmail: string | null = null): Promise<string[]> {
  const out: string[] = [];
  try {
    const sharing = await sharingBlocker(db, companyId);
    if (sharing) out.push(sharing);
    const owner = await db.prepare(`SELECT u.email, u.name FROM "company" c LEFT JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(companyId).first<{ email: string | null; name: string | null }>();
    const maker = owner?.name || owner?.email || "the owner";
    const to = toUser ? await db.prepare(`SELECT lower(email) AS email FROM "user" WHERE id = ? AND emailVerified = 1`).bind(toUser).first<{ email: string | null }>() : null;
    const toEmail = to?.email || inviteEmail?.toLowerCase() || null;
    let live: { who: string | null } | null;
    let regs: { domain: string; state: string; registrant: string | null }[];
    const LIVE = `FROM stripe_account WHERE company_id = ? AND mode = 'live' AND (details_submitted = 1 OR charges_enabled = 1)`;
    const REGS = `FROM domain_registration WHERE company_id = ? AND sandbox = 0 AND state IN ('checkout', 'paid', 'registering', 'registered')`;
    try {
      live = await db.prepare(`SELECT lower(onboarded_by_email) AS who ${LIVE}`).bind(companyId).first<{ who: string | null }>();
      regs = (await db.prepare(`SELECT domain, state, lower(registrant_email) AS registrant ${REGS}`).bind(companyId).all<{ domain: string; state: string; registrant: string | null }>()).results ?? [];
    } catch (e) {
      if (!clientMissing(e)) throw e;
      live = await db.prepare(`SELECT NULL AS who ${LIVE}`).bind(companyId).first<{ who: string | null }>();
      regs = (await db.prepare(`SELECT domain, state, NULL AS registrant ${REGS}`).bind(companyId).all<{ domain: string; state: string; registrant: string | null }>()).results ?? [];
    }
    if (live && !live.who) {
      out.push(`Live payments are in ${maker}'s name (Stripe verified them), and a Stripe account can't change hands: set them up again in the new owner's name, or ask support. Next time, setupPayments with for (the business owner's email) puts them in their name from day 1.`);
    } else if (live?.who && live.who !== toEmail) {
      out.push(`Live payments are in ${live.who}'s name (they verified with Stripe through our link): only they can take the company over with them, signed in with Google as ${live.who}. Otherwise ask support.`);
    }
    for (const d of regs) {
      if (!d.registrant) out.push(`${d.domain} is registered in ${maker}'s name (bought here, renewed from their card): a registrant change goes through support.`);
      else if (d.state !== "registered") out.push(`${d.domain} is still being bought: hand over once it is registered.`);
      else if (d.registrant !== toEmail) out.push(`${d.domain} is registered in ${d.registrant}'s name: only they can take the company over with it, signed in with Google as ${d.registrant}. Otherwise a registrant change goes through support.`);
    }
  } catch (e) {
    console.error("transfer blockers not read", String((e as Error)?.message || e).slice(0, 160));
    return ["We couldn't check the company's live payments and domains just now. Try again in a minute."];
  }
  return out;
}

/** What a handover to toUser takes along in their name (set up for them
 *  from day 1): live payments (verified, or a set-up link sent to them) and
 *  registered domains. An owner invite to someone without an account yet:
 *  inviteEmail. Empty before migration 0073, or on a failed read. */
export async function transferCarries(db: D1Database, companyId: string, toUser: string | null, inviteEmail: string | null = null): Promise<{ payments: "live" | "pending" | null; domains: string[] }> {
  try {
    const to = toUser ? await db.prepare(`SELECT lower(email) AS email FROM "user" WHERE id = ? AND emailVerified = 1`).bind(toUser).first<{ email: string | null }>() : null;
    const email = to?.email || inviteEmail?.toLowerCase() || null;
    if (!email) return { payments: null, domains: [] };
    const acct = await db
      .prepare(`SELECT lower(onboarded_by_email) AS who, lower(onboarding_for_email) AS sent FROM stripe_account WHERE company_id = ? AND mode = 'live'`)
      .bind(companyId)
      .first<{ who: string | null; sent: string | null }>();
    const { results } = await db
      .prepare(`SELECT domain FROM domain_registration WHERE company_id = ? AND state = 'registered' AND sandbox = 0 AND lower(registrant_email) = ? ORDER BY domain`)
      .bind(companyId, email)
      .all<{ domain: string }>();
    return { payments: acct?.who === email ? "live" : !acct?.who && acct?.sent === email ? "pending" : null, domains: (results ?? []).map((r) => r.domain) };
  } catch {
    return { payments: null, domains: [] };
  }
}

// ---------- The plan in a handover ----------
// Pricing v3 (pricing.ts): no plan and no slots, so nothing here holds a
// handover back; the company is active with any owner. The words and the
// new owner's card: mcp-members.ts.
const HANDOVER_PLAN_SET = `active = 1, activated_at = COALESCE(activated_at, ?3)`;

// ---------- The handover itself: one batch for both ways ----------

/*
 * handOver: hand a company over, once: the result when this call did it, else null.
 * Two ways lead here, with one link each: a transfer (members transfer, to
 * someone in the team: completeTransfer) and an owner invite (manageTeam invite
 * with role owner, to anyone by email: completeOwnerInvite). One D1 batch (a
 * transaction), each step only where this very handover happened:
 * - the company's owner becomes the new one, only while nothing blocks it
 *   (no live payments or real domain bought here in anyone's name but the
 *   new owner's verified email: the same as transferBlockers, checked in the
 *   same statement);
 * - the new owner's member row goes (if any), the old owner becomes an admin;
 * - the company's saved details (company-identity.ts: usually the old
 *   owner's own name, phone and address) go, unless they are the new
 *   owner's (their email: a client's details entered for them);
 * - a live Stripe onboarding never finished goes (with its client link),
 *   so the new owner verifies in their own name; unless it was sent to the
 *   new owner's email (setupPayments for): they go on with it;
 * - the company's registered domains (all in the new owner's name by now,
 *   or sandbox) are theirs: renewals and emails go to them, and the old
 *   owner's saved card is cleared, so it is never charged again (the new
 *   owner adds one: domain-sales.ts);
 * - any other open handover of the company goes; the link is used up.
 * The caller does the rest (the DO, the wallet, the emails: mcp-members.ts
 * afterTransfer). Before migration 0073: the same as before it (any live
 * payments or real domain blocks; nothing of the client's to keep).
 */
interface HandoverWay {
  /** SQL: this very handover's link is still open */
  pending: string;
  /** SQL: what else the move needs */
  gate: string;
  /** SQL: the statement that uses the link up (the batch's last) */
  consume: string;
}

// Every statement's parameters: ?1 new owner, ?2 company, ?3 now (ISO),
// ?4 old owner, ?5 the link's token hash, ?6 now (ms), ?7 the company's
// seat limit now (companyMembersMax: the old owner's, who pays until it moves)
const MOVED = `EXISTS (SELECT 1 FROM "company" WHERE id = ?2 AND user_id = ?1)`;
const TRANSFER_PENDING = `EXISTS (SELECT 1 FROM company_transfer WHERE company_id = ?2 AND token_hash = ?5 AND to_user = ?1 AND from_user = ?4 AND expires_at > ?6)`;
const INVITE_PENDING = `EXISTS (SELECT 1 FROM company_invite WHERE company_id = ?2 AND token_hash = ?5 AND role = 'owner' AND invited_by = ?4
  AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?6 AND lower(email) = ${TO_EMAIL_SQL})`;
const WAYS: Record<"transfer" | "invite", HandoverWay> = {
  // To someone in the team already
  transfer: {
    pending: TRANSFER_PENDING,
    gate: `EXISTS (SELECT 1 FROM company_member WHERE company_id = ?2 AND user_id = ?1)`,
    consume: `DELETE FROM company_transfer WHERE company_id = ?2 AND token_hash = ?5 AND ${MOVED}`
  },
  // To the invite's verified email; the old owner takes a seat as an admin
  invite: {
    pending: INVITE_PENDING,
    gate: `(SELECT COUNT(*) FROM company_member WHERE company_id = ?2 AND user_id != ?1) < ?7`,
    consume: `UPDATE company_invite SET accepted_at = ?6, accepted_by = ?1 WHERE company_id = ?2 AND token_hash = ?5 AND ${MOVED} AND ${INVITE_PENDING}`
  }
};

async function handOver(
  db: D1Database,
  way: HandoverWay,
  v: { companyId: string; fromUser: string; toUser: string; tokenHash: string; now: number },
  legacy: boolean
): Promise<{ fromUser: string; at: string } | null> {
  // The steps after the move check only that ?1 owns it now (MOVED) and
  // the link is open: so never start when ?1 isn't moving in from ?4 (a
  // stale link to someone who owns it already). Every handover also drops
  // the company's other open handovers, so none outlives an owner change.
  const cur = await db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(v.companyId).first<{ user_id: string }>();
  if (!cur || cur.user_id !== v.fromUser || v.fromUser === v.toUser) return null;
  const at = new Date(v.now).toISOString();
  const params = [v.toUser, v.companyId, at, v.fromUser, v.tokenHash, v.now, await companyMembersMax(db, v.companyId)];
  // Bind as many as the statement names (D1 refuses extra ones)
  const bind = (sql: string) => db.prepare(sql).bind(...params.slice(0, Math.max(...[...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])))));
  const here = `${MOVED} AND ${way.pending}`;
  const [took] = await db.batch([
    bind(
      `UPDATE "company" SET user_id = ?1, ${HANDOVER_PLAN_SET}
        WHERE id = ?2 AND user_id = ?4 AND ${way.pending} AND ${way.gate}
          AND NOT ${legacy ? LEGACY_LIVE_STRIPE_SQL : LIVE_STRIPE_SQL} AND NOT ${legacy ? LEGACY_BOUGHT_DOMAIN_SQL : BOUGHT_DOMAIN_SQL}`
    ),
    bind(`DELETE FROM company_member WHERE company_id = ?2 AND user_id = ?1 AND ${here}`),
    bind(`INSERT OR REPLACE INTO company_member (company_id, user_id, role, invited_by, created_at) SELECT ?2, ?4, 'admin', ?1, ?3 WHERE ${here}`),
    bind(`DELETE FROM company_identity WHERE company_id = ?2 AND NOT COALESCE(lower(email) = ${TO_EMAIL_SQL}, 0) AND ${here}`),
    ...(legacy
      ? [bind(`DELETE FROM stripe_account WHERE company_id = ?2 AND mode = 'live' AND details_submitted = 0 AND charges_enabled = 0 AND ${here}`)]
      : [
          bind(`DELETE FROM stripe_account WHERE company_id = ?2 AND mode = 'live' AND details_submitted = 0 AND charges_enabled = 0 AND NOT COALESCE(lower(onboarding_for_email) = ${TO_EMAIL_SQL}, 0) AND ${here}`),
          bind(`DELETE FROM stripe_setup_link WHERE company_id = ?2 AND NOT EXISTS (SELECT 1 FROM stripe_account WHERE company_id = ?2 AND mode = 'live') AND ${here}`),
          // The domains: the new owner's from now on; the old owner's card goes
          bind(
            `UPDATE domain_registration SET handed_over_from = user_id, handed_over_at = ?3, user_id = ?1, stripe_customer_id = NULL, payment_method_id = NULL, card_label = NULL, oneclick_at = NULL, updated_at = ?3
              WHERE company_id = ?2 AND state = 'registered' AND user_id != ?1 AND ${here}`
          )
        ]),
    bind(`DELETE FROM stripe_account_attempt WHERE company_id = ?2 AND mode = 'live' AND ${here}`),
    // Any other handover of the company (the old owner's) goes
    bind(`DELETE FROM company_transfer WHERE company_id = ?2 AND token_hash != ?5 AND ${here}`),
    bind(`UPDATE company_invite SET revoked_at = ?6 WHERE company_id = ?2 AND role = 'owner' AND token_hash != ?5 AND accepted_at IS NULL AND revoked_at IS NULL AND ${here}`),
    bind(way.consume)
  ]);
  return Number(took?.meta?.changes) > 0 ? { fromUser: v.fromUser, at } : null;
}

/** handOver, and again as before migration 0073 when it isn't applied */
async function handOverAny(db: D1Database, way: HandoverWay, v: { companyId: string; fromUser: string; toUser: string; tokenHash: string; now: number }) {
  let done: Awaited<ReturnType<typeof handOver>>;
  try {
    done = await handOver(db, way, v, false);
  } catch (e) {
    // It sells through the old owner's Stripe account since just now (0115's trigger)
    if (refusedBySharing(e)) return null;
    if (!clientMissing(e)) throw e;
    done = await handOver(db, way, v, true);
  }
  // Email on own domains paused for the old owner (mail-domain.ts
  // mailDomainGate): the new owner's own clock and email start at the next
  // check, if they lack the gate too (outside the batch: before migration
  // 0109 there is no such table)
  if (done) await db.prepare(`DELETE FROM mail_domain_pause WHERE company_id = ?`).bind(v.companyId).run().catch(() => null);
  // The old owner's daily ideas about it (they are by owner already: a
  // second lock), and the facts the new owner's own run would read
  if (done) await forgetCompanyIdeas(db, v.companyId).catch((e) => console.error("ideas forget on handover failed", String(e).slice(0, 160)));
  return done;
}

/** Complete a transfer (members transfer, /transfer/<token>), once: see handOver. */
export async function completeTransfer(db: D1Database, companyId: string, tokenHash: string, toUser: string, now = Date.now()): Promise<{ fromUser: string; at: string } | null> {
  const t = await db
    .prepare(`SELECT from_user, to_user FROM company_transfer WHERE company_id = ? AND token_hash = ? AND expires_at > ?`)
    .bind(companyId, tokenHash, now)
    .first<{ from_user: string; to_user: string }>();
  if (!t || t.to_user !== toUser) return null;
  return handOverAny(db, WAYS.transfer, { companyId, fromUser: t.from_user, toUser, tokenHash, now });
}

/** Accept an owner invite (manageTeam invite with role owner, /invite/<token>),
 *  once, for this signed-in user: their verified email must be the
 *  invite's, its inviter still the owner, a seat free for the inviter as an
 *  admin. See handOver. */
export async function completeOwnerInvite(db: D1Database, tokenHash: string, toUser: string, now = Date.now()): Promise<{ companyId: string; fromUser: string; at: string } | null> {
  const i = await db
    .prepare(`SELECT company_id, invited_by FROM company_invite WHERE token_hash = ? AND role = 'owner' AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?`)
    .bind(tokenHash, now)
    .first<{ company_id: string; invited_by: string }>();
  if (!i) return null;
  const done = await handOverAny(db, WAYS.invite, { companyId: i.company_id, fromUser: i.invited_by, toUser, tokenHash, now });
  return done ? { companyId: i.company_id, ...done } : null;
}
