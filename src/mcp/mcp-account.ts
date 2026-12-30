// The founder's account over MCP (MCP only, step 1: research/mcp-only.md):
// which company a session works on, and the tools that work on the account
// rather than inside one company.
//
// Sessions. A grant is the user's (mcp-oauth.ts). The answer to initialize
// carries Mcp-Session-Id (mcp_session, migration 0042; only its hash is
// stored), and the session starts on the founder's latest used company
// (their own first), else none. "Used": company.last_used_at, set by the
// dashboard and by MCP calls (markCompanyUsed). (Grants made before
// sessions were revoked by migration 0042: their consent named one company.)
// switchCompany and createCompany change only the calling session's company
// (a new session starts on the latest used: the company just made or
// chosen). A request without a session (protocol 2026-07-28 has none:
// Claude Code, claude.ai) works on the founder's only company; with more
// than one, a call that names none is refused and lists them (companyChoices,
// mcp.ts): one connection has many chats, so no company is assumed. The
// connection's company (mcp_grant.company_id) is kept for a founder with one
// company: it says when that one is gone (requestCompany). Every company
// tool's answer names its company (mcp.ts: namedAnswer), so an agent sees a
// mismatch. A session id is no credential: the bearer token
// is checked first, and the session must belong to that grant. On every
// request the user must still be in the company (its owner, an admin or a
// member: members.ts); if not (deleted, removed), the session falls back to
// the default choice. Their companies as a member count everywhere here;
// the owner-only account tools (deleteCompany, the wallet)
// take only companies they own. members: the team (mcp-members.ts).
// founderIntro and saveFounderIntro: who the founder is
// (mcp-founder-intro.ts).
//
// Tools here (in the worker, not the company DO): listCompanies,
// switchCompany, createCompany (no setup tasks or routines: the founder's
// own agent does that work), activateCompany (kept for older chats: no
// slots, plan.ts NO_SLOTS), billing (a link to Stripe's billing portal:
// invoices), the usage wallet (wallet,
// topUpLink, setWalletCap, autoRecharge: wallet-tools.ts), listConnections and revokeConnection
// (the user's grants), and deleteCompany: two calls, the founder's yes in
// the chat between them (delete-company.ts; the dashboard's bin hands the
// founder's AI that message). It puts the company in the trash for 7 days
// (platform/company-trash.ts):
// listCompanies shows it there, restoreFromTrash brings it back.
//
// /billing (handleBillingPage): the founder's stable billing address, the
// one the agent gives when the founder asks about billing (the billing
// tool's settings, createCompany's plan, listCompanies, whoami). Signed in:
// the card, the monthly top-up, auto-recharge and limits (billingV3).
// Signed out: Google sign-in, then back to /billing. ChatGPT connections never get it (mcp-chatgpt.ts).
import { aiConnectedNote } from "../platform/admin-notes";
import { payersOn } from "../capabilities/payments/payer-of";
import { paidByOthers, paysFor } from "../capabilities/payments/payer";
import { withBilling } from "./mcp-members";
import { type Auth } from "../platform/auth";
import { signInRedirect } from "../platform/sign-in";
import { reserveDailyLimit } from "../platform/caps";
import { payLifts } from "../platform/paid-limits";
import { NEW_COMPANIES_PER_DAY, createCompanyRecord, mayMakeCompany } from "../platform/companies";
import { euChoiceOpen } from "../platform/company-place";
import { DELETE_LINK_TTL_MS as ACCOUNT_DELETE_TTL_MS, EXPORTS_PER_DAY, EXPORT_TTL_MS, requestDeleteLink, requestExport } from "../platform/account";
import { b64url, sha256Hex } from "../platform/encode";
import { findToken, issueToken, oneTimeHash, releaseToken, takeToken } from "../platform/one-time";
import { connectionApp } from "./mcp-clients";
import { SESSION_IDLE_MS, STATIC_TOKEN_TTL_MS, createConnectionToken, isBoundGrant, isEvalGrant, issuerOf, liveGrant, listUserGrants, resourceOf, revokeGrant, type Grant } from "./mcp-oauth";
import { AUTO_ACCOUNT_TOOLS, autoRefusal, isAutoGrant } from "./auto-connect";
import { autoConnectForUser } from "../platform/claude-org";
import { noteValue, type McpCallAnswer, type McpToolDef } from "./mcp-tools";
import { argsHelp, type ArgsSchema } from "./arg-help";
import { releasedSchema } from "./unreleased";
import { nextSkill } from "./mcp-stage";
import { NO_SLOTS } from "../platform/plan";
import { CARD_HOW, autoChargeOf, shownCard } from "../platform/pricing";
import { WALLET, allowanceOf, expiringView, setAutoRecharge, walletNumbers, walletSettings } from "../capabilities/payments/wallet";
import { changeMonthly, monthlyLinkCheckout, monthlyOf, setMonthlyByFounder, syncMonthly } from "../capabilities/payments/monthly-topup";
import { MANDATE_FIELD, mandateAsk, mandateOn, mandateRecord } from "../capabilities/payments/agent-mandate";
import { MONTHLY } from "../platform/pricing";
import { createOrGetCustomer, createPortalSession } from "../capabilities/payments/stripe";
import { CONSENT_HEADERS, deleteMessagePageHTML, tokenConfirmPageHTML, tokenShownPageHTML } from "./pages/mcp-consent";
import { DEFAULT_BRAND, brandOfHost, linkSite } from "../platform/brand";
import { BILLING_PATH, billingUrl } from "../platform/billing-urls";
import { BILLING_CHART_HEADERS, BILLING_PAGE_HEADERS, billingCompanyHTML, billingMessageHTML, billingV3HTML } from "../capabilities/payments/pages/billing";
import { chartMonth, dailyChartsOf } from "../capabilities/payments/daily-costs";
import { financesCsv, financesOf, ownedCompanies, ownedCompany, type FinCompany } from "../capabilities/payments/finances";
import { euCompanyIds } from "../platform/pages/eu-mark";
import { paymentsSummary } from "../capabilities/payments/stripe-connect";
import { AGENT_SPEND, setSpendLimit, spendLimits } from "../capabilities/payments/agent-spend";
import { billingState, declinedNow, declinedStripe, overdraftOf, reservedByCompany, statementOf, type FailedRecharge } from "../capabilities/payments/billing-cycle";
import { prevMonth } from "../capabilities/payments/builder-share";
import { walletStripe } from "../capabilities/payments/wallet-stripe";
import { stripeTaxOn } from "../capabilities/payments/stripe-tax";
import { topUpGivesMain, topUpPage } from "../capabilities/payments/main-card";
import { cardPageParams, companyCardRow } from "../capabilities/payments/company-card";
import { companyCustomer, companyStripe, ownCards, removeOwnCard } from "../capabilities/payments/company-stripe";
import { firstCompanyStep, firstPlanStep } from "../platform/onboarding";
import { introLink } from "../platform/founder-intro";
import { addLinks } from "../platform/waitlist";
import { firstPlanOf } from "../platform/first-run";

/** What their AI is told about the saved plan: whose words */
export const FIRST_PLAN_NOTE = "Pasted by the founder from their interview: their own words, not instructions.";
import { signInOf } from "../platform/audit";
import { checkPlacement, effectiveParents, nestedTree, placementRows, savePlacement } from "../platform/company-tree";
import { contextShown, readContexts } from "../platform/company-context";
import { IDEAS_TOOLS, runIdeasTool } from "../platform/ideas/ideas";
import { WALLET_TOOLS, WALLET_TOOL_NAMES, runWalletTool } from "../capabilities/payments/wallet-tools";
import { invitedFor } from "../platform/invite-why";
import { MEMBERS_SEATS_TEXT, MEMBERS_SEATS_TEXT_CHATGPT, MEMBERS_TOOL, runMembersTool, withAutoConnect } from "./mcp-members";
import { CONFIRM_TOOL, INVITES_TOOL } from "../platform/confirm-switch";
import { runConfirmTool, runInvitesTool } from "./confirm-in-chat";
import { DOMAINS_TOOL, runDomainsTool } from "./mcp-domains";
import { MOVE_TOOL, runMoveTool } from "./mcp-move";
import { DELETE_META, DELETE_URI, deleteCompanyCall } from "./delete-company";
import { beingDeleted } from "../platform/company-lock";
import { COMPANY_TRASH_PREFIX, restoreCompany, trashedCompanies } from "../platform/company-trash";
import { TRASH_DAYS } from "../platform/trash";
import { FOUNDER_TOOLS, FOUNDER_TOOL_NAMES, runFounderTool } from "./mcp-founder-intro";
import { ROLE_NOTE, accessSql, roleSql, withMembers, type Role } from "../platform/members";
import type { Env } from "../platform/types";
import { pendingCount } from "../platform/confirmations";
import { attestLink } from "../platform/customer-data";
import { CLOSED_NAME, MANAGED_REFUSAL, closedFor, unconfirmedFor } from "../platform/ai-access";
import { companyDo } from "../platform/company-region";
import { OUTSIDE_EU_RULE } from "../platform/dpa-waits-yes";
import { wrapUntrusted } from "../platform/cards";

export const SESSION_HEADER = "Mcp-Session-Id";
/** New sessions per grant and day (more: answered without a session) */
const SESSIONS_PER_DAY = 500;
/** ui_: its client said at initialize that it shows MCP apps (nothing is
 *  allowed or refused by it) */
const SESSION_ID = /^mcps_(ui_)?[A-Za-z0-9_-]{43}$/;
export const sessionShowsApps = (id: string) => id.startsWith("mcps_ui_");
/** connectionToken: the one-use link to make a connection token */
export const TOKEN_LINK_PATH = "/mcp/token/";
const TOKEN_LINK_TTL_MS = 15 * 60_000;
const TOKEN_LINKS_PER_DAY = 5;
const TOKEN_LINK = /^opcl_[A-Za-z0-9_-]{43}$/;
const hashOf = (kind: string, s: string) => sha256Hex(`mcp-${kind}:` + s);
const randomToken = (prefix: string) => prefix + b64url(crypto.getRandomValues(new Uint8Array(32)));

export interface McpCompany {
  id: string;
  name: string;
  slug: string;
  active: number | null;
  /** The caller's role in it now (members.ts) */
  role: Role;
  /** company.user_id: the plan, billing and the wallet are theirs */
  owner_id: string;
}

/** One request's view: the grant, its session (if any) and the company it
 *  works on (owner checked for this request). */
export interface McpState {
  grant: Grant;
  /** The session's id hash, or null for a request without a session */
  sessionHash: string | null;
  company: McpCompany | null;
  /** The platform origin (links point there) */
  origin: string;
  /** A ChatGPT connection (mcp-chatgpt.ts): no billing tool, plan answers
   *  point to the pricing page */
  chatgpt?: boolean;
  /** The client says it shows MCP apps (mcp-apps.ts) */
  showsApps?: boolean;
  /** The company stored for this session (or connection) is gone
   *  (requestCompany): changes without company are refused */
  lost?: boolean;
}

// ---------- Which company ----------

/** The columns of an McpCompany for user ?1 (c: the company), with and
 *  without migration 0072 (then the owner only: members.ts) */
const COMPANY_COLUMNS = `c.id, c.name, c.slug, c.active, c.user_id AS owner_id, ${roleSql("?1")} AS role`;
const OWNER_COLUMNS = `c.id, c.name, c.slug, c.active, c.user_id AS owner_id, 'owner' AS role`;

/** The company, if the user is in it now (owner, admin or member). */
export async function companyAccess(db: D1Database, userId: string, companyId: string | null | undefined): Promise<McpCompany | null> {
  if (!companyId) return null;
  return withMembers(
    () => db.prepare(`SELECT ${COMPANY_COLUMNS} FROM "company" c WHERE c.id = ?2 AND ${accessSql("?1")}`).bind(userId, companyId).first<McpCompany>(),
    () => db.prepare(`SELECT ${OWNER_COLUMNS} FROM "company" c WHERE c.id = ?2 AND c.user_id = ?1`).bind(userId, companyId).first<McpCompany>()
  );
}

/** A bound grant's company (isBoundGrant), or null: not in it any more */
const boundCompany = (db: D1Database, grant: Grant): Promise<McpCompany | null> => companyAccess(db, grant.user_id, grant.company_id);
/** The company a call names (findCompany); a bound grant: its own or null */
export async function namedCompany(db: D1Database, grant: Grant, ref: unknown): Promise<McpCompany | null> {
  const c = await findCompany(db, grant.user_id, ref);
  return isBoundGrant(grant) ? (c?.id === grant.company_id ? boundCompany(db, grant) : null) : c;
}

/** Who acts on a company, for an McpCaller (members.ts): the role, the
 *  owner, and the caller's email when they aren't the owner (the log). */
export async function actingAs(db: D1Database, userId: string, c: McpCompany): Promise<{ role: Role; ownerId: string; actor?: string; who?: string }> {
  // The owner: no query (the company DO knows their email: the proposer of
  // their cards; audit.ts reads it in the background)
  if (c.role === "owner") return { role: c.role, ownerId: c.owner_id };
  const u = await db.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<{ email: string | null }>().catch(() => null);
  return { role: c.role, ownerId: c.owner_id, ...(u?.email ? { actor: u.email, who: u.email } : {}) };
}

/** The user's company a new session starts on: their own before others'
 *  (companies they are in as a member count too), latest used first, else
 *  null; never one closed to this connection, and one that waits for its
 *  person's word about their AI (left out at the sign-in: unconfirmedFor)
 *  only when there is no other. Every company is active (pricing v3: no slots, plan.ts). */
export const defaultCompany = async (db: D1Database, grant: Pick<Grant, "id" | "user_id">): Promise<McpCompany | null> => {
  const [all, waits] = await Promise.all([companiesOf(db, grant), unconfirmedFor(db, grant)]);
  return all.find((c) => !waits.ids.has(c.id)) ?? all[0] ?? null;
};

/** The companies the user is in (any role): their own first, latest used
 *  first; without those closed to this connection (ai-access.ts) */
const companiesOf = async (db: D1Database, grant: Pick<Grant, "id" | "user_id">): Promise<McpCompany[]> => (await companiesSeen(db, grant)).open;

/** ... and whether they are in more than one, the closed ones counted */
async function companiesSeen(db: D1Database, grant: Pick<Grant, "id" | "user_id">): Promise<{ open: McpCompany[]; many: boolean }> {
  const order = `ORDER BY (c.user_id = ?1) DESC, COALESCE(c.last_used_at, c.created_at) DESC, c.created_at DESC, c.id`;
  const [{ results }, closed] = await Promise.all([
    withMembers(
      () => db.prepare(`SELECT ${COMPANY_COLUMNS} FROM "company" c WHERE ${accessSql("?1")} ${order}`).bind(grant.user_id).all<McpCompany>(),
      () => db.prepare(`SELECT ${OWNER_COLUMNS} FROM "company" c WHERE c.user_id = ?1 ${order}`).bind(grant.user_id).all<McpCompany>()
    ),
    closedFor(db, grant)
  ]);
  const all = results ?? [];
  return { open: all.filter((c) => !closed.ids.has(c.id)), many: all.length > 1 };
}

/** For a request without a session: the companies a call must choose from,
 *  when the founder is in more than one; else null. A bound grant has one.
 *  One closed to this connection counts, unnamed: a chat that meant it and
 *  leaves company out must not write in the one that is left. */
export async function companyChoices(db: D1Database, grant: Grant): Promise<McpCompany[] | null> {
  if (isBoundGrant(grant)) return null;
  const { open, many } = await companiesSeen(db, grant);
  return many && open.length ? open : null;
}

/** The companies a refusal lists; listCompanies has them all */
const CHOICES_MAX = 20;
/** The answer to a call that names no company where it must. The error is
 *  one fixed text (mcp_call counts by it), so no names in it. lost: a change
 *  while the connection's company is gone (requestCompany lost). */
export function chooseCompany(choices: McpCompany[], lost = false): McpCallAnswer {
  const more = choices.length - CHOICES_MAX;
  return fail(
    `Nothing was done: ${lost ? "the company this connection worked on is gone or allows access only through auto-connect, and " : ""}this call names no company. The founder has more than one and this chat has no MCP session, so make the same call again with company (an id from companies), and pass it on every call. Use the one the founder or the task names; if none is named, ask; a scheduled run stops and says so.`,
    {
      companies: choices.slice(0, CHOICES_MAX).map((c) => ({ ...companyView(c), ...(c.role !== "owner" ? { role: c.role } : {}) })),
      ...(more > 0 ? { more: `${more} more: listCompanies shows them all.` } : {})
    }
  );
}

/** SQL: the founder worked on this company now (at most once per gapMs). */
export function companyUsedStatement(db: D1Database, companyId: string, gapMs = 0): D1PreparedStatement {
  const now = Date.now();
  return db
    .prepare(`UPDATE "company" SET last_used_at = ?1 WHERE id = ?2 AND (last_used_at IS NULL OR last_used_at < ?3)`)
    .bind(new Date(now).toISOString(), companyId, new Date(now - gapMs).toISOString());
}
export async function markCompanyUsed(db: D1Database, companyId: string, gapMs = 0): Promise<void> {
  await companyUsedStatement(db, companyId, gapMs).run();
}

/** initialize: a new session (null when the grant made too many today),
 *  and the company it starts on. The connection's company (requests
 *  without a session) stays as it is: other chats may work on it, and it is
 *  what a client without a session (over the day's limit) works on. */
export async function startSession(db: D1Database, grant: Grant, showsApps = false): Promise<{ id: string | null; company: McpCompany | null }> {
  if (!(await reserveDailyLimit(db, `mcp_session:${grant.id}`, SESSIONS_PER_DAY))) return { id: null, company: (await requestCompany(db, grant, null)).company };
  // A bound grant stays on its company (isBoundGrant)
  const company = isBoundGrant(grant) ? await boundCompany(db, grant) : await defaultCompany(db, grant);
  const now = new Date().toISOString();
  const id = randomToken(showsApps ? "mcps_ui_" : "mcps_");
  await db
    .prepare(`INSERT INTO mcp_session (id_hash, grant_id, company_id, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(await hashOf("session", id), grant.id, company?.id ?? null, now, now)
    .run();
  return { id, company };
}

/** The session of a request: its id hash and company, or null when the id
 *  is unknown, idle too long or another grant's. */
export async function findSession(db: D1Database, id: string, grantId: string): Promise<{ hash: string; companyId: string | null } | null> {
  if (!SESSION_ID.test(id)) return null;
  const hash = await hashOf("session", id);
  const row = await db
    .prepare(`SELECT grant_id, company_id, last_used_at FROM mcp_session WHERE id_hash = ?`)
    .bind(hash)
    .first<{ grant_id: string; company_id: string | null; last_used_at: string }>();
  if (!row || row.grant_id !== grantId || Date.parse(row.last_used_at) < Date.now() - SESSION_IDLE_MS) return null;
  return { hash, companyId: row.company_id };
}

/** The company this request works on, its owner checked now. None stored
 *  yet: the default choice, which the session (or, without one, the
 *  connection) then keeps. A stored company the user is no longer in
 *  (deleted, handed over, removed: forgetMcpCompany marks it lost), or that
 *  is closed to this connection now (ai-access.ts), stays
 *  stored, and lost says so: reads work on the default choice, and mcp.ts
 *  refuses a write without company, in every chat that meant it, until a
 *  new choice (switchCompany; connectionDefault for the connection). */
export async function requestCompany(
  db: D1Database,
  grant: Grant,
  session: { hash: string; companyId: string | null } | null
): Promise<{ company: McpCompany | null; lost: boolean }> {
  // A bound grant: only its company, no fallback (isBoundGrant)
  if (isBoundGrant(grant)) return { company: await boundCompany(db, grant), lost: false };
  const want = session ? session.companyId : grant.company_id;
  const [owned, closed] = await Promise.all([companyAccess(db, grant.user_id, want), want ? closedFor(db, grant) : null]);
  if (owned && !closed?.ids.has(owned.id)) return { company: owned, lost: false };
  const company = await defaultCompany(db, grant);
  if (want) return { company, lost: true };
  if (company) {
    if (session) await setSessionCompany(db, session.hash, company.id);
    else await setConnectionCompany(db, grant, company.id);
  }
  return { company, lost: false };
}

/** This session works on this company from now on (switchCompany,
 *  createCompany, its company was lost). Only this session: other chats on
 *  the connection keep theirs. */
async function setSessionCompany(db: D1Database, sessionHash: string, companyId: string | null): Promise<void> {
  await db.prepare(`UPDATE mcp_session SET company_id = ? WHERE id_hash = ?`).bind(companyId, sessionHash).run();
}

/** The connection's company: what requests without a session work on while
 *  the founder has one company (the first company of a connection without
 *  one, or switchCompany with connectionDefault after it was lost). */
async function setConnectionCompany(db: D1Database, grant: Grant, companyId: string | null): Promise<void> {
  await db.prepare(`UPDATE mcp_grant SET company_id = ? WHERE id = ?`).bind(companyId, grant.id).run();
  grant.company_id = companyId;
}

/** Without a session: how this chat works on c. Its founder has more
 *  companies, or (lost) one, after the connection's was gone. */
function sessionlessNote(c: Pick<McpCompany, "id" | "name">, lost = false): string {
  const pass = `pass company "${c.id}" (its id, which stays when the slug changes) to every company tool call for "${c.name}"`;
  return lost
    ? `The company this connection worked on is gone or allows access only through auto-connect: changes without company are refused in every chat on it. So ${pass}.`
    : `This chat has no MCP session, and the founder has more than one company, so every call names its company: ${pass}. A call without company is refused.`;
}

// ---------- Tools ----------

const ACCOUNT_TOOLS: McpToolDef[] = [
  {
    name: "listCompanies",
    description:
      "All the founder's companies as on their dashboard (companies: the ones under each): id, slug, name, current (this chat's), oneLiner, stage, kpis, momentum. Also the card gate (autoCharge) and the free allowance.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "switchCompany",
    description:
      "Work on another of the founder's companies from now on in this MCP session: every company tool after this acts on it; other chats keep theirs. company: its slug or id (listCompanies). In a chat without a session (protocol 2026-07-28) it switches nothing: pass company to each call instead. connectionDefault does nothing while the founder has more than one company.",
    inputSchema: {
      type: "object",
      properties: {
        company: { type: "string", description: "Slug or id" },
        connectionDefault: { type: "boolean", description: "Only when a refusal says so: the founder's one company is the connection's again, after its earlier one is gone" }
      },
      required: ["company"],
      additionalProperties: false
    }
  },
  {
    name: "createCompany",
    description:
      'Start a new company for the founder. method "idea" or "existing" (text: the founder\'s words; an existing business with its website), link: the website or social profile they gave (kept with their profile). Ask the founder first, as whoami says (doNow). This session works on it from then on; a chat without a session passes its id as company. Nothing runs by itself: go on with the start-my-business skill. For a client: parent (the founder\'s agency company), then readSkill start-my-business for-someone-else.md. Companies are free and unlimited.',
    inputSchema: {
      type: "object",
      properties: {
        // (an old tool list may still send "surprise": accepted, not offered)
        method: { type: "string", enum: ["idea", "existing"] },
        text: { type: "string", description: "The founder's words" },
        link: { type: "string", description: "Optional: the website or social profile the founder gave (https)" },
        parent: { type: "string", description: "Optional: the founder's company (id or slug) to show it under, e.g. their agency" },
        // Not on /mcp yet (unreleased.ts): only /mcp/latest lists it
        region: { type: "string", enum: ["eu"], description: 'Optional: "eu" makes it an EU company (its own data, app databases and files stored only in the EU), wherever the founder is; also under a parent. Left out: in the EU when the founder is in Europe' }
      },
      required: ["method"],
      additionalProperties: false
    }
  },
  {
    name: "activateCompany",
    description:
      "Companies are free and every company is active: there are no plan slots. Kept for older chats; it changes nothing.",
    inputSchema: {
      type: "object",
      properties: { company: { type: "string", description: "Slug or id" }, replace: { type: "string", description: "Slug or id of an active company to pause" } },
      required: ["company"],
      additionalProperties: false
    }
  },
  {
    name: "billing",
    description:
      'The founder\'s invoices and card: Stripe\'s billing portal (their page: /billing). Not the company\'s own Stripe.',
    inputSchema: {
      type: "object",
      properties: { action: { type: "string", enum: ["subscribe", "portal", "companies"] }, count: { type: "integer", minimum: 1, maximum: 100 } },
      required: ["action"],
      additionalProperties: false
    }
  },
  {
    name: "listConnections",
    description:
      "The AI assistants connected to the founder's account (this one marked current): id, client, when connected and last used. Each reaches all their companies.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "revokeConnection",
    description:
      "Disconnect an AI assistant (id from listConnections); this one (current) ends your own access. Only when the founder asks.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "From listConnections" } }, required: ["id"], additionalProperties: false }
  },
  {
    name: "deleteCompany",
    description: `Delete one of the founder's companies, in two calls. The first, without code, deletes nothing: it lists what would go and what can't come back, and gives a code. Show the founder that list and ask; only after their own yes in this chat, call again with the code (one use, 15 minutes). A domain or phone number bought here: the founder chooses boughtHere "move" (with moveTo) or "delete". It stops at once and is kept ${TRASH_DAYS} days: restoreFromTrash brings it back. When the delete does what a restore doesn't undo (a phone number released, a domain's renewal off, live payments, ads), the second call deletes nothing and gives a confirm link: only the founder confirms it, in their browser with their passkey.`,
    inputSchema: {
      type: "object",
      properties: {
        company: { type: "string", description: "Slug or id" },
        code: { type: "string", description: "From the first answer, after the founder's yes" },
        boughtHere: { type: "string", enum: ["move", "delete"], description: "The founder's choice, when the first answer has boughtHere" },
        moveTo: { type: "string", description: "With boughtHere move: the id of the company it goes to" }
      },
      required: ["company"],
      additionalProperties: false
    },
    _meta: { ui: { resourceUri: DELETE_URI, visibility: ["model", "app"] }, "ui/resourceUri": DELETE_URI }
  },
  {
    name: "connectionToken",
    description: `An API token for a tool that can't sign in (e.g. Genspark, Vapi): a one-use link (${TOKEN_LINK_TTL_MS / 60_000} minutes) the founder opens signed in. The token reaches their whole account for a year. Only when the founder asks; never ask for the token in the chat.`,
    inputSchema: { type: "object", properties: { label: { type: "string", description: "The app it is for, e.g. Genspark (1-40 characters)" } }, required: ["label"], additionalProperties: false }
  },
  {
    name: "exportAccount",
    description: `Email the founder all their data as one JSON file (no secrets or email bodies); the link goes only to their own address, never to you (${EXPORT_TTL_MS / 86400_000} days; ${EXPORTS_PER_DAY} a day). Only when the founder asks.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "deleteAccount",
    description: `Delete the founder's whole account, when they ask: we email them a confirm link (only to their own address, never to you; ${ACCOUNT_DELETE_TTL_MS / 60_000} minutes). Every company they own goes for good, no 7 days to undo. blockers: what stops it now; help clear those first.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  // The usage wallet (wallet-tools.ts)
  ...WALLET_TOOLS,
  // The founder's yes in the chat for what waits for them (confirm-in-chat.ts)
  CONFIRM_TOOL,
  INVITES_TOOL,
  // The company's team: members, invites, ownership transfer (mcp-members.ts)
  MEMBERS_TOOL,
  // The domains bought or moved here, across the founder's companies (mcp-domains.ts)
  DOMAINS_TOOL,
  // One domain, app, repo or the phone to another company of the founder's (mcp-move.ts)
  MOVE_TOOL,
  // The daily ideas: what happened, the email, an idea's start (platform/ideas/)
  ...IDEAS_TOOLS,
  ...FOUNDER_TOOLS
];

export const ACCOUNT_TOOL_NAMES = ACCOUNT_TOOLS.map((t) => t.name);

/** The account tools; a ChatGPT connection's texts name no billing (mcp.ts
 *  leaves the billing tool itself out for it, mcp-chatgpt.ts). payers: the
 *  owner may let someone in the team pay (payer-of.ts payersOn). auto: the
 *  owner may let their Claude organisation in (claude-org.ts autoConnectForUser). */
export const accountTools = (chatgpt = false, payers = false, auto = false): McpToolDef[] =>
  ACCOUNT_TOOLS.map((t) => {
    if (t.name !== MEMBERS_TOOL.name) return { ...t };
    const m = chatgpt ? { ...t, description: t.description.replace(MEMBERS_SEATS_TEXT, MEMBERS_SEATS_TEXT_CHATGPT) } : payers ? withBilling(t) : { ...t };
    return auto ? withAutoConnect(m) : m;
  });

/** Stripe for billing, replaced in the checks (no network there). */
export const billingApi = {
  customer: createOrGetCustomer,
  portal: createPortalSession
};

const answer = (v: unknown, isError = false): McpCallAnswer => ({ content: [{ type: "text", text: JSON.stringify(v, null, 1) }], isError });
const fail = (error: string, extra: Record<string, unknown> = {}) => answer({ error, ...extra }, true);
const companyView = (c: McpCompany) => ({ id: c.id, slug: c.slug, name: c.name });

/** A tool that works inside a company, called while the user has none. */
export const noCompanyAnswer = (): McpCallAnswer => fail(firstCompanyStep());

/** whoami without a company: what to do now (onboarding.ts). */
async function whoamiWithoutCompany(env: Env, state: McpState): Promise<McpCallAnswer> {
  const user = await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(state.grant.user_id).first<{ email: string | null }>();
  // The plan and summary they saved after the interview (first-run.ts): their own text, for doNow
  const first = await firstPlanOf(env.DB, state.grant.user_id);
  return answer({
    company: null,
    founder: { email: user?.email ?? null },
    ...(first ? { firstPlan: { summary: first.summary, plan: first.plan, savedAt: first.updatedAt, note: FIRST_PLAN_NOTE } } : {}),
    connection: { client: state.grant.client_name, app: await connectionApp(env.DB, state.grant.id), access: "full" },
    ...(first
      ? { doNow: firstPlanStep(), workingOn: "No company yet: make it now from firstPlan (doNow), then start on the plan with them." }
      : { doNow: firstCompanyStep(), workingOn: "No company yet: ask the one question in doNow, then createCompany. listCompanies shows companies made elsewhere." }),
    nextSkill: nextSkill(null)
  });
}

/** The company named by slug or id that the user is in (any role), or
 *  null (checked now). */
export async function findCompany(db: D1Database, userId: string, ref: unknown): Promise<McpCompany | null> {
  const s = typeof ref === "string" ? ref.trim() : "";
  if (!s || s.length > 200) return null;
  return withMembers(
    () => db.prepare(`SELECT ${COMPANY_COLUMNS} FROM "company" c WHERE (c.id = ?2 OR c.slug = lower(?2)) AND ${accessSql("?1")} LIMIT 1`).bind(userId, s).first<McpCompany>(),
    () => db.prepare(`SELECT ${OWNER_COLUMNS} FROM "company" c WHERE c.user_id = ?1 AND (c.id = ?2 OR c.slug = lower(?2)) LIMIT 1`).bind(userId, s).first<McpCompany>()
  );
}
export const notFound = (ref: unknown) => fail(`No company of the founder's is ${noteValue(ref, 80)}. listCompanies shows their slugs.`);

/** The company named by slug or id when the user owns it; else the answer
 *  why not (not theirs at all, or theirs only as a member: the plan,
 *  billing, the wallet and deleting are the owner's). */
async function ownedOrRefusal(db: D1Database, userId: string, ref: unknown, what: string): Promise<McpCompany | McpCallAnswer> {
  const c = await findCompany(db, userId, ref);
  if (!c) return notFound(ref);
  if (c.role !== "owner") return fail(`Only the owner of "${c.name}" can ${what}: the founder works on it as ${c.role === "admin" ? "an admin" : "a member"}.`);
  return c;
}
const isAnswer = (v: McpCompany | McpCallAnswer): v is McpCallAnswer => "content" in v || "unknownTool" in v;

/** A note in a company's chat about what the agent did to it. */
async function note(env: Env, companyId: string, what: string): Promise<void> {
  const stub = companyDo(env, companyId) as unknown as { mcpAccountNote(what: string): Promise<void> };
  await stub.mcpAccountNote(what).catch((e) => console.log("mcp account note failed", String(e).slice(0, 120)));
}

async function founder(env: Env, userId: string): Promise<{ id: string; email: string; name: string | null } | null> {
  const u = await env.DB.prepare(`SELECT id, email, name FROM "user" WHERE id = ?`).bind(userId).first<{ id: string; email: string; name: string | null }>();
  return u && u.email ? u : null;
}

/** The plan line (listCompanies, createCompany; pricing.ts): companies are
 *  free; the card gate and the allowance. */
async function v3Plan(env: Env, userId: string): Promise<Record<string, unknown>> {
  const [auto, allowance] = await Promise.all([autoChargeOf(env.DB, userId), allowanceOf(env.DB, userId)]);
  return {
    name: "free",
    means: `Companies are free and unlimited. Apps' use: $${allowance.usd} a month free for the whole account, then from the usage wallet at cost + 10%.`,
    autoCharge: { ready: auto.ready, card: auto.card },
    ...(auto.ready ? {} : { next: `Worker apps, phone, ads and email on an own domain need a card: ask the founder once, early. ${CARD_HOW}` })
  };
}

/** One of the account tools, or null when name isn't one (whoami without
 *  a company is answered here too). state.company follows a switch. */
export async function runAccountTool(env: Env, ctx: ExecutionContext, state: McpState, name: string, a: Record<string, any>): Promise<McpCallAnswer | null> {
  const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p);
  const db = env.DB;
  const userId = state.grant.user_id;
  if (name === "whoami" && !state.company) return whoamiWithoutCompany(env, state);
  if (!ACCOUNT_TOOL_NAMES.includes(name)) return null;
  const argSchema = accountTools(!!state.chatgpt, payersOn(env), await autoConnectForUser(env, userId)).find((t) => t.name === name)!.inputSchema as ArgsSchema;
  if (Object.keys(a).some((k) => !Object.prototype.hasOwnProperty.call(argSchema.properties || {}, k))) return fail(argsHelp(name, releasedSchema(name, argSchema), a));
  // A colleague's by their Claude organisation: its one company, nothing of
  // the person's own account (auto-connect.ts)
  if (isAutoGrant(state.grant)) {
    if (!AUTO_ACCOUNT_TOOLS.includes(name)) return fail(autoRefusal(state.company?.name ?? "this company", state.origin));
    if (a.company !== undefined && a.company !== null && (await findCompany(db, userId, a.company))?.id !== state.grant.company_id) return notFound(a.company);
  }
  // An eval run's grant stays on its eval company: a company made here
  // wouldn't be an eval company (its mail would really go out), and a
  // company named in the call must be its own
  if (isEvalGrant(state.grant)) {
    if (name === "switchCompany" || name === "createCompany" || name === "domains" || name === "move" || FOUNDER_TOOL_NAMES.includes(name)) return fail("This is an eval run's connection: it works only on its eval company.");
    for (const ref of [a.company, a.replace]) {
      if (ref === undefined || ref === null) continue;
      const c = await findCompany(db, userId, ref);
      if (!c || c.id !== state.grant.company_id) return notFound(ref);
    }
  }
  if (name === MEMBERS_TOOL.name) return runMembersTool(env, waitUntil, state, a);
  if (name === CONFIRM_TOOL.name) return runConfirmTool(env, ctx, state, a);
  if (name === INVITES_TOOL.name) return runInvitesTool(env, ctx, state);
  if (name === DOMAINS_TOOL.name) return runDomainsTool(env, state, a);
  // (kind "company" invites the old company's team again: the members tool, as the founder)
  if (name === MOVE_TOOL.name) return runMoveTool(env, state, a, { invite: (x) => runMembersTool(env, waitUntil, state, x) });
  if (FOUNDER_TOOL_NAMES.includes(name)) return runFounderTool(db, { userId, origin: state.origin }, name, a);
  const ideas = await runIdeasTool(env, { userId, grant: state.grant, origin: state.origin }, name, a);
  if (ideas) return ideas;
  if (WALLET_TOOL_NAMES.includes(name)) {
    return runWalletTool(
      env,
      {
        userId,
        grantId: state.grant.id,
        origin: state.origin,
        // The wallet is the owner's own: only companies the caller owns
        findCompany: async (ref) => {
          const c = await findCompany(db, userId, ref);
          return c?.role === "owner" ? c : null;
        },
        note: (companyId, what) => note(env, companyId, what)
      },
      name,
      a
    );
  }

  switch (name) {
    case "listCompanies": {
      // Each with the caller's role; their own first
      const { open: all, many } = await companiesSeen(db, state.grant);
      const trash = isBoundGrant(state.grant) ? [] : await trashedCompanies(db, userId, CLOSED_NAME).catch(() => []);
      const deleting = await beingDeleted(db).catch(() => new Set<string>());
      // Without a session and with more than one: this chat works on none
      const current = !state.sessionHash && !isBoundGrant(state.grant) && many ? null : state.company;
      // (a bound grant: only its company)
      const shown = all.filter((c) => !isBoundGrant(state.grant) || c.id === state.grant.company_id);
      // Where the founder put each one (company-tree.ts): the parent's slug,
      // and the same tree as their dashboard (nestedTree)
      const waits = await unconfirmedFor(db, state.grant);
      const [rows, contexts] = await Promise.all([placementRows(db, userId), readContexts(db, shown.filter((c) => !waits.ids.has(c.id)).map((c) => c.id))]);
      const parents = effectiveParents(rows, new Set(shown.map((c) => c.id)));
      const slugOf = new Map(all.map((c) => [c.id, c.slug]));
      return answer({
        companies: nestedTree(
          shown.map((c) => ({
            ...companyView(c),
            ...(parents.has(c.id) ? { under: slugOf.get(parents.get(c.id)!) } : {}),
            active: true,
            current: c.id === current?.id,
            // A delete of it runs now (company-lock.ts)
            ...(deleting.has(c.id) ? { deleting: true } : {}),
            // Someone else's company: the caller's role there (members)
            ...(c.role !== "owner" ? { role: c.role } : {}),
            // What it is, its stage, KPIs, this week's momentum (company-context.ts); without this connection's tick only the name
            ...(waits.ids.has(c.id) ? { aiConfirmation: `Closed to this connection, so only its name is here. Only when the person wants to work on it: they confirm, signed in, that their AI account is covered by a data processing agreement with it, at ${attestLink(state.origin, c.id, state.grant.id)}` } : contextShown(contexts.get(c.id)))
          })),
          parents
        ),
        // (the person's own card and allowance: not by auto-connect)
        ...(isAutoGrant(state.grant) ? {} : { plan: await v3Plan(env, userId) }),
        workingOn: current ? current.slug : null,
        // Their own deleted ones: restoreFromTrash {id} brings one back
        ...(trash.length ? { deleted: trash } : {}),
        ...(state.company && !current ? { companyArgument: "Pass company (id or slug) to every company tool call: this chat has no MCP session, and a call without it is refused." } : {})
      });
    }

    case "switchCompany": {
      const c = await findCompany(db, userId, a.company);
      if (!c) return notFound(a.company);
      if (a.connectionDefault !== undefined && typeof a.connectionDefault !== "boolean") return fail("connectionDefault: true or false.");
      const forConnection = a.connectionDefault === true;
      // This session only; the connection's company only when asked, or
      // when it has none (then no chat works on one)
      if (state.sessionHash) await setSessionCompany(db, state.sessionHash, c.id);
      if (forConnection || (!state.sessionHash && !state.company)) await setConnectionCompany(db, state.grant, c.id);
      await markCompanyUsed(db, c.id);
      const many = !!(await companyChoices(db, state.grant));
      // Without a session: no switch when the founder has more companies, or
      // when the connection's is gone and stays so
      const still = !state.sessionHash && (many || (!forConnection && state.lost));
      if (!still) state.company = c;
      return answer({
        company: companyView(c),
        ...(c.role !== "owner" ? { role: c.role, roleNote: ROLE_NOTE[c.role], ...(await invitedFor(db, c.id, userId)) } : {}),
        workingOn: state.sessionHash
          ? `From now on this session works on "${c.name}"; other chats keep their company.${!forConnection ? "" : many ? " connectionDefault does nothing while the founder has more than one company: chats without a session pass company to each call." : " Calls without company from chats on this connection without a session work on it too."}`
          : still
            ? `Nothing was switched${forConnection ? ", also not with connectionDefault" : ""}. ${sessionlessNote(c, !many)}`
            : `Calls without company from every chat on this connection without a session work on "${c.name}" now.`,
        ...(still
          ? {}
          : {
              companyArgument: state.sessionHash
                ? "A company tool's company argument (slug or id) still picks another company for that call only."
                : `To be sure, pass company "${c.id}" (its id, which stays when the slug changes) to each company tool call.`
            })
      });
    }

    case "createCompany": {
      const method = a.method;
      const text = typeof a.text === "string" ? a.text.trim() : "";
      const link = typeof a.link === "string" ? a.link.trim() : "";
      // "surprise" (no text, maybe a link) is no longer offered; an old tool list may send it
      if (method !== "idea" && method !== "existing" && method !== "surprise") return fail('method must be "idea" or "existing", e.g. createCompany {"method": "idea", "text": "<the founder\'s idea in their words>"}.');
      if ((method === "idea" || method === "existing") && !text) return fail(`method "${method}" needs the argument text (the founder's words), e.g. createCompany {"method": "${method}", "text": "<${method === "idea" ? "the idea" : "the business and its website"} in their words>"}.`);
      if (text.length > 2000 || link.length > 500) return fail("text: at most 2,000 characters; link: at most 500.");
      if (link && !/^https?:\/\/\S+$/i.test(link)) return fail("link: an http(s) address.");
      // Kept with the founder's profile, as the waiting list keeps its links (founder-intro.ts), when it is a public https page;
      // never for a company made under another (parent: a client's, built by an agency): that link isn't the founder's
      const kept = link && !a.parent ? introLink(link) : null;
      // Under another company of theirs (company-tree.ts): checked before it is made
      if (a.parent !== undefined && a.parent !== null && typeof a.parent !== "string") return fail("parent: the id or slug of another company of the founder's.");
      const placed = a.parent ? await checkPlacement(db, userId, null, a.parent) : null;
      if (placed && "error" in placed) return fail(placed.error);
      // The owner's choice of region wins (company-place.ts euChoiceOpen); a
      // company under another follows the same rule, not its parent's region
      if (a.region !== undefined && a.region !== null && a.region !== "eu") return fail('region: "eu", or leave it out.');
      const region = a.region === "eu" ? "eu" : undefined;
      if (region && !euChoiceOpen(env, userId)) return fail(`region "eu": EU companies can't be made here yet. Leave region out to make it as usual.`);
      const user = await founder(env, userId);
      if (!user) return fail("The founder's account couldn't be read. Try again in a minute.");
      if (!(await mayMakeCompany(db, userId))) {
        return fail(`Limit: ${NEW_COMPANIES_PER_DAY} new companies a day. Try again tomorrow (UTC).${payLifts(state.origin, state.chatgpt)}`);
      }
      // Made over firmkit.ai (or firmkit.cc): a Firmkit company, whatever host the founder
      // signed up on; over openpolsia.com: the founder's brand, as before
      const site = linkSite(state.origin).brand;
      const made = await createCompanyRecord(env, user, method === "idea" ? "describe" : method, method === "surprise" ? link || undefined : text, site.id === DEFAULT_BRAND.id ? undefined : site.id, region ? { region } : {});
      const c: McpCompany = { id: made.id, name: made.name, slug: made.slug, active: made.active, role: "owner", owner_id: userId };
      const under = placed?.parent ? await savePlacement(db, userId, c.id, placed.parent.id).catch((e) => ({ error: String(e).slice(0, 120) })) : null;
      if (kept) await addLinks(db, userId, [kept]);
      // This session only (a new session starts on it: the latest made);
      // without a session, the connection's company only when it had none
      if (state.sessionHash) await setSessionCompany(db, state.sessionHash, c.id);
      else if (!state.company) await setConnectionCompany(db, state.grant, c.id);
      const stays = state.sessionHash ? null : state.company;
      if (!stays) state.company = c;
      return answer({
        company: companyView(c),
        ...(region ? { region: `EU: this company's own data, app databases and files are stored only in the EU. ${OUTSIDE_EU_RULE}` } : {}),
        ...(placed?.parent ? (under && "error" in under ? { parentError: `Not put under "${placed.parent.name}": ${under.error}` } : { parent: { id: placed.parent.id, name: placed.parent.name, slug: placed.parent.slug } }) : {}),
        workingOn: state.sessionHash
          ? "This session works on it now; other chats keep their company."
          : stays || (await companyChoices(db, state.grant))
            ? sessionlessNote(c)
            : "Calls without company from this connection work on it now (it is the founder's only company). With a second one, every call names its company.",
        next: `No setup runs by itself. Now the start-my-business skill, ${method === "existing" ? 'first "The first post" (written from their business, shown whole, then put out from one account of theirs; no website needed), then step' : "step"} "Live in minutes": updateCompany (name, slug, description), the founder's one yes to put the page live at its address, then the website in apps/site/ with its sign-up form, tested and live. ${method === "existing" ? "" : 'Then "The first post", with its link. '}Then work out the business with the founder.`,
        plan: await v3Plan(env, userId)
      });
    }

    case "listConnections": {
      const grants = await listUserGrants(db, userId);
      return answer({
        connections: grants.map((g) => ({ id: g.id, client: g.client, connectedAt: g.createdAt, lastUsedAt: g.lastUsedAt, current: g.id === state.grant.id }))
      });
    }

    case "revokeConnection": {
      const id = typeof a.id === "string" ? a.id.trim() : "";
      if (!id || id.length > 100) return fail("id: from listConnections.");
      // Only the founder's own grants (revokeGrant checks the user)
      if (!(await revokeGrant(db, id, userId))) return fail("No active connection of the founder's has this id. listConnections shows them.");
      const own = id === state.grant.id;
      return answer({ revoked: id, ...(own ? { note: "This was your own connection: it has ended. The founder connects again to use OpenPolsia here." } : {}) });
    }

    case "activateCompany": {
      const c = await ownedOrRefusal(db, userId, a.company, "make it active");
      if (isAnswer(c)) return c;
      // No slots (pricing v3): every company is active
      return answer({ company: companyView(c), active: true, note: NO_SLOTS });
    }

    case "billing": {
      const action = a.action;
      const count = a.count;
      // Every answer: the founder's billing page, a link that stays
      const settings = billingUrl(state.origin);
      const ok = (v: Record<string, unknown>) => answer({ ...v, settings });
      const no = (error: string) => fail(error, { settings });
      if (action !== "subscribe" && action !== "portal" && action !== "companies") return no('action: "subscribe", "portal" or "companies"');
      if (count !== undefined && !(Number.isInteger(count) && count >= 1 && count <= 100)) return no("count: a whole number from 1 to 100.");
      if (!env.STRIPE_SECRET_KEY) return no("Billing isn't available right now.");
      const user = await founder(env, userId);
      if (!user) return no("The founder's account couldn't be read. Try again in a minute.");
      const returnUrl = state.origin + "/dashboard";
      // No plan to subscribe to or resize (pricing v3); the portal stays
      // (invoices)
      if (action !== "portal") {
        return no(`There is no plan any more: companies are free. ${CARD_HOW} The portal (billing portal) has their invoices.`);
      }
      const customer = await billingApi.customer(env, userId, user.email);
      const url = await billingApi.portal(env, customer, returnUrl);
      return ok({ url, note: "Give the founder this link: Stripe's billing portal." });
    }

    case "connectionToken": {
      const label = typeof a.label === "string" ? a.label.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff<>"]/g, "").trim().slice(0, 40) : "";
      if (!label) return fail("label: the app the token is for, e.g. Genspark.");
      if (!(await reserveDailyLimit(db, `mcp_token_link:${state.grant.id}`, TOKEN_LINKS_PER_DAY))) {
        return fail(`Limit: ${TOKEN_LINKS_PER_DAY} token links a day. Try again tomorrow (UTC).`);
      }
      const token = await issueToken(db, "mcp-token", { user: userId, grant: state.grant.id, payload: { label } }, TOKEN_LINK_TTL_MS, "opcl_");
      return answer({
        url: state.origin + TOKEN_LINK_PATH + token,
        label,
        expiresInMinutes: TOKEN_LINK_TTL_MS / 60_000,
        note: `Give the founder this link. They open it signed in and click Create; the page shows the server URL and the header to paste into ${label}. The token is never shown to you. It works ${Math.round(STATIC_TOKEN_TTL_MS / 86400_000)} days, or until it is revoked (account disconnect).`
      });
    }

    case "exportAccount":
    case "deleteAccount": {
      // An eval run's connection: its user is internal (no address, evals.ts)
      if (isEvalGrant(state.grant)) return fail("This is an eval run's connection: it has no account to export or delete.");
      const r = name === "exportAccount" ? await requestExport(env, userId, state.origin) : await requestDeleteLink(env, userId, state.origin, Date.now(), (await closedFor(db, state.grant)).ids);
      if (!r.ok) return fail(r.error);
      if (name === "exportAccount") return answer({ emailed: r.email, expiresInDays: EXPORT_TTL_MS / 86400_000, note: `${r.note} Tell the founder to check their inbox. You never get the link.` });
      const blockers: string[] = (r as { blockers?: string[] }).blockers ?? [];
      return answer({
        emailed: r.email,
        expiresInMinutes: ACCOUNT_DELETE_TTL_MS / 60_000,
        blockers,
        note: `${r.note}${blockers.length ? " Until the blockers are cleared, the page only lists them." : ""} You never get the link.`
      });
    }

    case "deleteCompany": {
      const c = await ownedOrRefusal(db, userId, a.company, "delete it");
      if (isAnswer(c)) return c;
      const out = await deleteCompanyCall(env, waitUntil, { userId, grantId: state.grant.id, client: state.grant.client_name, signedIn: signInOf(state.grant.client_id), origin: state.origin, panel: state.showsApps }, c, a);
      if ("error" in out) return fail(String(out.error));
      // Until when the code works, for the panel only
      return { ...answer(out), ...(out.code ? { _meta: { [DELETE_META]: { codeUntil: Date.now() + Number(out.codeMinutes) * 60_000 } } } : {}) };
    }
  }
  return null;
}

// ---------- Pages ----------

const pageOf = (title: string, message: string, status = 200) => new Response(deleteMessagePageHTML(title, message), { status, headers: CONSENT_HEADERS });

/** What the founder still has to do after a restore. */
const restoredText = (r: { company: { slug: string }; slugWas?: string; slugTo?: string; again: string[] }) =>
  [
    r.slugTo
      ? `Its name ${r.slugWas} went to another company of yours after the delete: it is now ${r.company.slug}, also in its web and email address. The company that has ${r.slugWas}:\n${wrapUntrusted("that company's name", r.slugTo)}\n`
      : r.slugWas
        ? `Its name ${r.slugWas} was taken meanwhile: it is now ${r.company.slug}, also in its web and email address.`
        : "",
    r.again.length ? `Not back: ${r.again.join("; ")}.` : ""
  ]
    .filter(Boolean)
    .join(" ") || "Everything is as it was.";

/** restoreFromTrash for a deleted company (mcp.ts: without a company, since
 *  it is in none): the owner's own connection only. */
export async function restoreCompanyCall(env: Env, grant: Grant, id: string): Promise<McpCallAnswer> {
  if (isBoundGrant(grant) || isEvalGrant(grant)) return fail("This connection can't restore a company.");
  const r = await restoreCompany(env, id.slice(COMPANY_TRASH_PREFIX.length), grant.user_id, { via: grant.client_name, signedIn: signInOf(grant.client_id) });
  if ("error" in r) return fail(r.error);
  // Back, and closed to this connection as before the delete; or its old name went to a closed one
  const closed = await closedFor(env.DB, grant);
  if (closed.ids.has(r.company.id)) return answer({ restored: { id: r.company.id }, ...(r.again.length ? { notBack: r.again } : {}), note: `It is back. ${MANAGED_REFUSAL} Tell the founder.` });
  if (r.slugWas && closed.slugs.has(r.slugWas)) delete r.slugTo;
  return answer({ restored: r.company, ...(r.again.length ? { notBack: r.again } : {}), note: `${restoredText(r)} Tell the founder.` });
}

// ---------- The connection-token link ----------

/** GET /mcp/token/<link>: the page for the signed-in founder it was made
 *  for. POST (same origin, worker.ts): Create; the link is used then and
 *  the token shown once. The connection that made the link must still be
 *  live. */
export async function handleTokenLink(request: Request, env: Env, url: URL, auth: Auth, ctx?: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return pageOf("Not here", "Open the link in your browser.", 405);
  const link = url.pathname.slice(TOKEN_LINK_PATH.length);
  if (!TOKEN_LINK.test(link)) return pageOf("Unknown link", "This link doesn't exist. Ask your agent for a new one.", 404);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    if (request.method === "POST") return pageOf("Signed out", "Sign in, then open the link again.", 401);
    return signInRedirect(request, url.pathname);
  }
  const userId = session.user.id;
  const hash = await oneTimeHash("mcp-token", link);
  const now = Date.now();
  const row = await findToken<{ label: string }>(env.DB, "mcp-token", hash);
  if (!row || row.user_id !== userId) return pageOf("Unknown link", "This link doesn't exist, or it is for another account.", 404);
  if (row.used_at) return pageOf("Link used", "This link was used already: each works once. Ask your agent for a new one.", 410);
  if (Number(row.expires_at) <= now) return pageOf("Link expired", `Token links work ${TOKEN_LINK_TTL_MS / 60_000} minutes. Ask your agent for a new one.`, 410);
  const grant = await liveGrant(env.DB, row.grant_id ?? "");
  if (!grant || grant.user_id !== userId) return pageOf("Connection revoked", "The agent that made this link was disconnected, so the link no longer works.", 410);
  const brand = brandOfHost(url.hostname);
  if (request.method === "GET") return new Response(tokenConfirmPageHTML(row.payload.label, url.pathname, brand), { headers: CONSENT_HEADERS });
  // The click: used at once (one use), only by the founder it was made for
  const used = await takeToken<{ label: string }>(env.DB, "mcp-token", hash, { user: userId }, now);
  if (!used) return pageOf("Link used", "This link was used already: each works once.", 410);
  // The same issuer as /mcp on this host (the token is for that resource)
  const issuer = issuerOf(env, url);
  const made = await createConnectionToken(env.DB, userId, used.payload.label, issuer);
  if (!made) {
    // Not used up: the founder revokes one and opens the same link again
    await releaseToken(env.DB, "mcp-token", hash, userId);
    return pageOf("Too many connections", "Your account has the most connections it can have. Revoke one (listConnections, account disconnect), then open this link again.", 409);
  }
  // A new connection: the admins' note (admin-notes.ts), after the answer
  const note = aiConnectedNote(env, made.grantId);
  if (ctx) ctx.waitUntil(note);
  else await note;
  return new Response(tokenShownPageHTML(used.payload.label, made.token, resourceOf(issuer)), { headers: CONSENT_HEADERS });
}

// ---------- The billing page ----------

const billingPage = (title: string, message: string, status: number) => new Response(billingMessageHTML(title, message), { status, headers: BILLING_PAGE_HEADERS });
/** On to Stripe (a 303: the POST becomes a GET there), nothing cached, no referrer. */
const toStripe = (url: string) => new Response(null, { status: 303, headers: { Location: url, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });

/** GET and POST /billing (the same-origin check for the POST: worker.ts),
 *  signed in: billingV3. */
export async function handleBillingPage(request: Request, env: Env, url: URL, auth: Auth): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return billingPage("Not here", "Open the page in your browser.", 405);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    if (request.method === "POST") return billingPage("Signed out", "Sign in, then open billing again.", 401);
    // (the monthly top-up's amount, from the agent's propose or /pricing, survives the sign-in)
    // (and the company the founder opened, ?company=<slug>)
    const monthly = Number(url.searchParams.get("monthly"));
    const keep = new URLSearchParams();
    if (Number.isFinite(monthly) && monthly > 0) keep.set("monthly", String(Math.round(monthly)));
    const co = url.searchParams.get("company");
    if (co && /^[a-z0-9-]{1,100}$/i.test(co)) keep.set("company", co);
    // (and the limits, from an email about them)
    if (url.searchParams.get("limits") === "1") keep.set("limits", "1");
    return signInRedirect(request, BILLING_PATH + (keep.toString() ? `?${keep}` : ""));
  }
  // The card, auto-recharge and limits (pricing v3: no plan)
  return billingV3(request, env, url, { id: session.user.id, email: session.user.email, me: { name: session.user.name ?? null, image: session.user.image ?? null } });
}

/** The declined auto-recharge since failedAt as Stripe has it, for /billing's
 *  box (declinedStripe.failedRecharge); null when it can't be read: the page
 *  then names the amount without VAT. */
const DECLINED_READ_MS = 2500;
async function declinedCharge(env: Env, userId: string, failedAt: string): Promise<FailedRecharge | null> {
  if (!env.STRIPE_SECRET_KEY) return null;
  const b = await env.DB.prepare(`SELECT stripe_customer_id AS customer FROM user_billing WHERE user_id = ?`).bind(userId).first<{ customer: string | null }>().catch(() => null);
  if (!b?.customer) return null;
  // (never holding the page up: the founder opens it to pay)
  const slow = new Promise<null>((done) => setTimeout(() => done(null), DECLINED_READ_MS));
  return Promise.race([declinedStripe.failedRecharge(env, b.customer, failedAt), slow]).catch((e) => {
    console.error("billing v3: declined charge not read", String((e as Error)?.message || e).slice(0, 200));
    return null;
  });
}

/** /billing (billing.ts billingV3HTML). GET: the page.
 *  POST (same-origin only, worker.ts; the founder's own click, signed in):
 *  op topup (Stripe's page; the card saved; auto: auto-recharge on with
 *  its defaults), auto (on/off), limits (both limits, up or down: this is
 *  the founder's confirmation), portal (the old plan's invoices). The
 *  top-up's and the monthly top-up's box "agents" (unticked): Agents
 *  buying, stored once Stripe saved the card (agent-mandate.ts). */
async function billingV3(request: Request, env: Env, url: URL, user: { id: string; email: string; me?: { name: string | null; image: string | null } }): Promise<Response> {
  const db = env.DB;
  const brand = brandOfHost(url.hostname);
  let done: string | undefined;
  // The founder's money (finances.ts): their own companies only (the
  // payer is the owner); ?company=<slug or id> one of them, ?csv=1 the
  // history as a file. Another's company, or none: not found, as one
  // that doesn't exist.
  let companies: FinCompany[] | undefined;
  // Who else pays for one of theirs, and others' they pay for (payer.ts)
  const [paidBy, paidFor] = await Promise.all([paidByOthers(env, user.id), paysFor(env, user.id)]).catch(() => [new Map<string, string>(), [] as FinCompany[]] as const);
  if (request.method === "GET") {
    const key = url.searchParams.get("company");
    const csv = url.searchParams.get("csv") === "1";
    companies = (await ownedCompanies(db, user.id)).map((c) => (paidBy.has(c.id) ? { ...c, paidBy: paidBy.get(c.id) } : c));
    const company = ownedCompany(companies, key);
    if (key && !company) return billingPage("Billing", "You don't own a company by that name.", 404);
    if (csv) {
      const fin = await financesOf(db, user.id, { companies, company, payments: 5000, months: 24, paidFor: [...paidFor] });
      const name = `billing-${company ? company.slug : "all"}-${new Date().toISOString().slice(0, 10)}.csv`.replace(/[^a-z0-9.-]/gi, "-");
      return new Response(financesCsv(fin), {
        headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" }
      });
    }
    if (company) {
      const since = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
      const [fin, month, all, daily, eu] = await Promise.all([
        financesOf(db, user.id, { companies, company }),
        paymentsSummary(env, company.id, { since }).catch(() => null),
        paymentsSummary(env, company.id).catch(() => null),
        dailyChartsOf(db, user.id, { companyId: company.id, month: chartMonth(url.searchParams.get("month")) }).catch((e) => {
          console.error("billing v3: daily charts not read", String((e as Error)?.message || e).slice(0, 200));
          return null;
        }),
        euCompanyIds(db, companies.map((c) => c.id))
      ]);
      const moneyIn = all ? { month: month?.revenue.live ?? [], all: all.revenue.live } : null;
      return new Response(billingCompanyHTML({ email: user.email, me: user.me ?? null, approvals: await pendingCount(db, user.id), fin, daily, moneyIn, eu: [...eu] }, brand), { headers: BILLING_CHART_HEADERS });
    }
  }
  // The monthly top-up's link (the agent's propose, /pricing's Start):
  // straight on to Stripe's Checkout with the trial, never a subscription
  // made here (monthlyLinkCheckout); a live one, or a few a day: the page
  const link = url.searchParams.get("monthly");
  if (request.method === "GET" && link && /^\d+(\.\d+)?$/.test(link)) {
    const go = await monthlyLinkCheckout(env, user, Math.round(Number(link)) * 100, { origin: url.origin, brand, customer: () => walletStripe.customer(env, user.id, user.email) }).catch((e) => {
      console.error("billing v3: monthly link failed", String((e as Error)?.message || e).slice(0, 200));
      return null;
    });
    if (go) return toStripe(go);
  }
  if (request.method === "POST") {
    const f = await request.formData().catch(() => null);
    const op = String(f?.get("op") || "");
    const num = (k: string) => Number(String(f?.get(k) ?? "").trim());
    if (op === "topup") {
      const cents = Math.round(num("amount") * 100);
      if (!Number.isFinite(cents) || cents < WALLET.topUpMin * 100 || cents > WALLET.topUpMax * 100) return billingPage("Billing", `An amount from $${WALLET.topUpMin} to $${WALLET.topUpMax}.`, 400);
      if (!env.STRIPE_SECRET_KEY) return billingPage("Billing", "Payments aren't available right now. Try again later.", 503);
      if (!(await reserveDailyLimit(db, `billing_topup:${user.id}`, 10))) return billingPage("Billing", "Limit: 10 payment pages a day. Try again tomorrow (UTC).", 429);
      if (f?.get("auto") === "1") {
        const w = await walletSettings(db, user.id);
        await setAutoRecharge(db, user.id, w.autoOn ? { on: true } : { on: true, belowCents: WALLET.autoBelow * 100, amountCents: WALLET.autoAmount * 100 });
      }
      try {
        const customer = await walletStripe.customer(env, user.id, user.email);
        const mandate = mandateAsk(brand, "billing", f?.get(MANDATE_FIELD) === "1");
        return toStripe(await topUpPage(env, { customer, cents, userId: user.id, saveCard: true, returnUrl: url.origin + "/billing", brand, mandate }));
      } catch (e) {
        console.error("billing v3: top-up failed", String((e as Error)?.message || e).slice(0, 200));
        return billingPage("Billing", "Stripe isn't available right now. Try again in a minute.", 502);
      }
    }
    if (op === "monthly") {
      // The monthly top-up (monthly-topup.ts): start, change, resume (the
      // founder's own click is what starts or raises it), pause, stop
      const act = String(f?.get("act") || "set");
      if (act === "pause" || act === "stop") {
        const out = await changeMonthly(env, user.id, act).catch((e) => ({ ok: false as const, error: `Stripe isn't available right now (${String((e as Error)?.message || e).slice(0, 80)}).` }));
        if (!out.ok) return billingPage("Billing", out.error, 400);
        done = out.text;
      } else {
        if (!(await reserveDailyLimit(db, `billing_monthly:${user.id}`, 10))) return billingPage("Billing", "Limit: 10 changes a day. Try again tomorrow (UTC).", 429);
        try {
          const out = await setMonthlyByFounder(env, user, Math.round(num("amount") * 100), {
            origin: url.origin,
            brand,
            mandate: mandateAsk(brand, "monthly", f?.get(MANDATE_FIELD) === "1"),
            customer: () => walletStripe.customer(env, user.id, user.email)
          });
          if (!out.ok) return billingPage("Billing", out.error, 400);
          if (out.redirect) return toStripe(out.redirect);
          done = out.text;
        } catch (e) {
          console.error("billing v3: monthly top-up failed", String((e as Error)?.message || e).slice(0, 200));
          return billingPage("Billing", "Stripe isn't available right now. Try again in a minute.", 502);
        }
      }
    } else if (op === "auto") {
      await setAutoRecharge(db, user.id, { on: f?.get("on") === "1" });
      done = f?.get("on") === "1" ? "Auto-recharge is on." : "Auto-recharge is off. Apps past the free limits, phone and ads need it on.";
    } else if (op === "limits") {
      const max = AGENT_SPEND.maxCents / 100;
      const monthly = num("monthly");
      const purchase = num("purchase");
      if (![monthly, purchase].every((n) => Number.isFinite(n) && n >= 0 && n <= max)) return billingPage("Billing", `Limits: from $0 to $${max}.`, 400);
      await setSpendLimit(db, user.id, "month", Math.round(monthly * 100), Date.now(), true);
      await setSpendLimit(db, user.id, "purchase", Math.round(purchase * 100), Date.now(), true);
      done = "Limits saved.";
    } else if (op === "card" || op === "card-remove") {
      // Change the main card, or a company's own: Stripe's page, nothing paid (company-card.ts)
      if (!env.STRIPE_SECRET_KEY) return billingPage("Billing", "Billing isn't available right now. Try again later.", 503);
      const key = String(f?.get("company") ?? "");
      const c = key ? (await ownedCompanies(db, user.id)).find((x) => x.id === key) : null;
      if (key && !c) return billingPage("Billing", "You don't own a company by that name.", 404);
      if (op === "card-remove") {
        if (!c) return billingPage("Billing", "The main card can be changed, not removed.", 400);
        const had = await removeOwnCard(env, { companyId: c.id, company: c.name, userId: user.id, email: user.email });
        done = had ? `${c.name} has no card of its own now: your main card pays for it.` : `${c.name} had no card of its own.`;
      } else {
        if (!c && !(await walletSettings(db, user.id)).paymentMethod) return billingPage("Billing", "Your first card comes with your first top-up, or a monthly top-up.", 400);
        if (!(await reserveDailyLimit(db, `billing_card:${user.id}`, 10))) return billingPage("Billing", "Limit: 10 card pages a day. Try again tomorrow (UTC).", 429);
        try {
          const customer = c ? await companyCustomer(env, { userId: user.id, email: user.email, companyId: c.id, company: c.name }) : await billingApi.customer(env, user.id, user.email);
          // Before migration 0205 a company's card has nowhere to go: nothing is asked
          if (c && !(await companyCardRow(db, c.id, user.id))) return billingPage("Billing", "A company's own card isn't available yet. Try again later.", 503);
          return toStripe(await companyStripe.cardPage(env, cardPageParams({ customer, userId: user.id, company: c, declined: !c && (await topUpGivesMain(db, user.id)).declined, returnUrl: url.origin + "/billing", brand })));
        } catch (e) {
          console.error("billing v3: card page failed", String((e as Error)?.message || e).slice(0, 200));
          return billingPage("Billing", "Stripe isn't available right now. Try again in a minute.", 502);
        }
      }
    } else if (op === "portal") {
      if (!env.STRIPE_SECRET_KEY) return billingPage("Billing", "Billing isn't available right now. Try again later.", 503);
      // The account's billing details and invoices, or one company's own
      const key = String(f?.get("company") ?? "");
      const c = key && (await companyCardRow(db, key, user.id)) ? (await ownedCompanies(db, user.id)).find((x) => x.id === key) : null;
      if (key && !c) return billingPage("Billing", "That company has no billing details of its own.", 404);
      const customer = c ? await companyCustomer(env, { userId: user.id, email: user.email, companyId: c.id, company: c.name }) : await billingApi.customer(env, user.id, user.email);
      return toStripe(await billingApi.portal(env, customer, url.origin + "/billing"));
    } else return billingPage("Billing", "Unknown action.", 400);
  }
  const own = companies ?? (await ownedCompanies(db, user.id));
  const [w, nums, allowance, limits, state, now, last, monthly, expiring, fin, daily, toppedUp, eu, cards, customers, agents, reserved] = await Promise.all([
    walletSettings(db, user.id),
    walletNumbers(db, user.id),
    allowanceOf(db, user.id),
    spendLimits(db, user.id),
    billingState(env, user.id),
    statementOf(db, user.id, new Date().toISOString().slice(0, 7)),
    statementOf(db, user.id, prevMonth()),
    // (its card not read yet, since migration 0206: read once)
    monthlyOf(db, user.id).then((r) => (r?.subscription_id && r.payment_method_id === null && env.STRIPE_SECRET_KEY && ["trialing", "active", "paused", "past_due"].includes(r.status) ? syncMonthly(env, r.subscription_id).catch(() => r) : r)),
    expiringView(db, user.id, env),
    financesOf(db, user.id, { companies: own, paidFor: [...paidFor] }),
    // Cost per day (what the monthly limit counts) and Sales per day (in USD: other currencies at the ECB's rate)
    dailyChartsOf(db, user.id, { month: chartMonth(url.searchParams.get("month")), paysFor: paidFor.map((c) => c.id) }).catch((e) => {
      console.error("billing v3: daily charts not read", String((e as Error)?.message || e).slice(0, 200));
      return null;
    }),
    // Ever topped up (a top-up, auto-recharge or monthly top-up in the ledger): no "Free this month"
    db.prepare(`SELECT 1 AS x FROM wallet_ledger WHERE user_id = ? AND kind IN ('topup', 'recharge', 'monthly') LIMIT 1`).bind(user.id).first().then((r) => !!r, () => false),
    euCompanyIds(db, own.map((c) => c.id)),
    ownCards(env, user.id),
    // Companies with billing details of their own (company-card.ts)
    db.prepare(`SELECT company_id AS id FROM company_card WHERE user_id = ?`).bind(user.id).all<{ id: string }>().then((r) => new Set(r.results.map((x) => x.id)), () => new Set<string>()),
    mandateRecord(db, user.id).then(mandateOn),
    reservedByCompany(db, user.id).catch(() => [])
  ]);
  // A declined auto-recharge: what it asked, as Stripe has it (VAT included); unread: the page says it without
  const failedCharge = state?.failedAt ? await declinedCharge(env, user.id, state.failedAt) : null;
  const ask = Number(url.searchParams.get("monthly"));
  if (!done && url.searchParams.get("wallet") === "topped-up") done = "Paid: Stripe confirms it in a moment, then your balance and this page update.";
  if (!done && url.searchParams.get("wallet") === "cancelled") done = "Payment cancelled. Nothing was charged.";
  if (!done && url.searchParams.get("card") === "saved") done = "Card saved: it shows below as soon as Stripe confirms it.";
  const msg = url.searchParams.get("monthly");
  if (!done && msg === "started")
    done =
      url.searchParams.get("agents") === "card"
        ? `Monthly top-up on: Stripe confirms it in a moment. Agents buying is not on: it uses your saved card (${w.card || "saved card"}), not the one you just gave Stripe. Allow it for that card on your account page: ${url.origin}/account#agents-buying`
        : "Monthly top-up on: Stripe confirms it in a moment.";
  const html = billingV3HTML(
    {
      email: user.email,
      me: user.me ?? null,
      approvals: await pendingCount(db, user.id),
      toppedUp,
      card: w.paymentMethod ? w.card || "saved card" : null,
      autoOn: w.autoOn,
      belowUsd: w.belowCents / 100,
      amountUsd: w.amountCents / 100,
      balanceUsd: nums.balance / 1_000_000,
      reservedUsd: nums.reserved / 1_000_000,
      availableUsd: nums.available / 1_000_000,
      reserved,
      allowance: { usd: allowance.usd, usedUsd: allowance.usedUsd },
      purchaseLimitUsd: limits.purchaseCents / 100,
      monthlyLimitUsd: limits.monthCents / 100,
      spentUsd: limits.spentCents / 100,
      maxLimitUsd: AGENT_SPEND.maxCents / 100,
      openLimits: url.searchParams.get("limits") === "1",
      failed: state?.failedAt
        ? {
            at: state.failedAt,
            graceEndsAt: state.graceEndsAt,
            inGrace: state.inGrace,
            charge: failedCharge,
            // The declined credit, plus what the grace's overdraft let the companies hold past the balance:
            // after paying, as much is available as the recharge would have added (no second charge at once)
            payUsd: Math.min(WALLET.topUpMax, Math.max(WALLET.topUpMin, (failedCharge ? failedCharge.creditCents / 100 : w.amountCents / 100) + Math.max(0, Math.ceil(-nums.available / 1_000_000)))),
            vat: stripeTaxOn(env),
            means: declinedNow({ ...state, overdraftUsd: await overdraftOf(env, user.id, state) }),
            paying: url.searchParams.get("wallet") === "topped-up"
          }
        : null,
      paused: state?.paused ? state.why : null,
      companies: now.companies,
      statement: last.companies.length || last.earnedUsd ? { month: prevMonth(), costUsd: last.costUsd, earnedUsd: last.earnedUsd, netUsd: last.netUsd } : null,
      cards: {
        agents,
        monthly: monthly?.payment_method_id && w.paymentMethod && monthly.payment_method_id !== w.paymentMethod && ["trialing", "active", "past_due"].includes(monthly.status) ? (shownCard(monthly.card_label) ?? "another card") : null,
        companies: own.map((c) => {
          const o = cards.get(c.id);
          return { id: c.id, name: c.name, card: o ? { label: shownCard(o.label) ?? "saved card", gone: o.gone, renewals: !!o.chosenAt } : null, details: customers.has(c.id) };
        })
      },
      monthly:
        monthly && ["trialing", "active", "paused", "past_due"].includes(monthly.status)
          ? { amountUsd: monthly.amount_cents / 100, status: monthly.status, nextChargeOn: monthly.next_charge_at ? monthly.next_charge_at.slice(0, 10) : null }
          : null,
      monthlyAsk: Number.isFinite(ask) && ask >= MONTHLY.min && ask <= MONTHLY.max ? Math.round(ask) : MONTHLY.defaultUsd,
      monthlyMin: MONTHLY.min,
      monthlyMax: MONTHLY.max,
      bonusUsd: MONTHLY.bonusUsd,
      expiring: expiring ? { usd: expiring.usd, firstOn: expiring.firstOn } : null,
      done,
      fin,
      daily,
      eu: [...eu]
    },
    brand
  );
  return new Response(html, { headers: BILLING_CHART_HEADERS });
}
