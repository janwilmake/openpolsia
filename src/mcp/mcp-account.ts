// The founder's account over MCP (MCP only, step 1: research/mcp-only.md):
// which company a session works on, and the tools that work on the account
// rather than inside one company.
//
// Sessions. A grant is the user's (mcp-oauth.ts). The answer to initialize
// carries Mcp-Session-Id (mcp_session, migration 0042; only its hash is
// stored), and the session starts on the founder's latest used company that
// is paid and active (subscribed and company.active = 1, plan.ts), else the
// latest usable one, else none. "Used": company.last_used_at, set by the
// dashboard and by MCP calls (markCompanyUsed). (Grants made before
// sessions were revoked by migration 0042: their consent named one company.)
// switchCompany and createCompany change only the calling session's company
// (a new session starts on the latest used: the company just made or
// chosen). A request without a session (protocol 2026-07-28 has none:
// Claude Code, claude.ai) works on the connection's company
// (mcp_grant.company_id), which every chat on the connection shares: a
// switch or a new company in one chat never moves it (only switchCompany
// with connectionDefault, a connection without a company, or a lost company
// does); such a chat passes company to each call instead. Every company
// tool's answer names its company (mcp.ts: namedAnswer), so an agent sees a
// mismatch. A session id is no credential: the bearer token
// is checked first, and the session must belong to that grant. On every
// request the user must still be in the company (its owner, an admin or a
// member: members.ts); if not (deleted, removed), the session falls back to
// the default choice. Their companies as a member count everywhere here;
// the owner-only account tools (activateCompany, deleteCompany, the wallet)
// take only companies they own. members: the team (mcp-members.ts).
//
// Tools here (in the worker, not the company DO): listCompanies,
// switchCompany, createCompany (no setup tasks or routines: the founder's
// own agent does that work), activateCompany (plan.ts rules), billing
// (links only: Stripe Checkout, the billing portal, and the portal's page
// to change the number of companies; the founder confirms on Stripe's own
// page, the webhook syncs the plan), the usage wallet (wallet,
// topUpLink, setWalletCap, autoRecharge: wallet-tools.ts), listConnections and revokeConnection
// (the user's grants), and deleteCompany, which only makes a one-use
// confirm link (15 minutes) for the founder: GET /mcp/delete/<token> shows
// "Delete <name>" to the signed-in founder it was made for, and the POST
// (same-origin only, worker.ts; the founder types the company's name, the
// grant that made the link must still be live) does what the dashboard's
// delete does (companies.ts). The agent can't use the link itself: it
// needs the founder's browser session.
//
// /billing (handleBillingPage): the founder's stable billing address, the
// one the agent gives when the founder asks about billing (the billing
// tool's settings, createCompany's plan, listCompanies, whoami). Signed in:
// a subscriber goes on to Stripe's billing portal (a fresh session each
// time); on the free plan a page with the plan and a Subscribe button (a
// same-origin POST: Checkout, one company). Signed out: Google sign-in,
// then back to /billing. ChatGPT connections never get it (mcp-chatgpt.ts).
import { type Auth } from "../platform/auth";
import { signInRedirect } from "../platform/sign-in";
import { reserveDailyLimit } from "../platform/caps";
import { dailyLimit, isPaidAccount, payLifts } from "../platform/paid-limits";
import { deleteCompanyEverything, createCompanyRecord } from "../platform/companies";
import { DELETE_LINK_TTL_MS as ACCOUNT_DELETE_TTL_MS, EXPORTS_PER_DAY, EXPORT_TTL_MS, requestDeleteLink, requestExport } from "../platform/account";
import { b64url, sha256Hex } from "../platform/encode";
import { SESSION_IDLE_MS, STATIC_TOKEN_TTL_MS, createConnectionToken, isEvalGrant, issuerOf, liveGrant, listUserGrants, resourceOf, revokeGrant, type Grant } from "./mcp-oauth";
import { noteValue, type McpCallAnswer, type McpToolDef } from "./mcp-tools";
import { argsHelp, type ArgsSchema } from "./arg-help";
import { nextSkill } from "./mcp-stage";
import { NO_SLOTS, activateCompany, getPlan, isInactive, nextSwitchAt, setPreferredActivation } from "../platform/plan";
import { CARD_HOW, autoChargeOf, pricingV3On } from "../platform/pricing";
import { WALLET, allowanceOf, expiringView, setAutoRecharge, walletNumbers, walletSettings } from "../capabilities/payments/wallet";
import { changeMonthly, monthlyLinkCheckout, monthlyOf, setMonthlyByFounder } from "../capabilities/payments/monthly-topup";
import { MONTHLY } from "../platform/pricing";
import { setWalletCapV3 } from "../capabilities/payments/wallet-tools";
import { createCheckoutSession, createOrGetCustomer, createPortalSession, createSubscriptionUpdateSession, customerSubscriptions, planPriceText } from "../capabilities/payments/stripe";
import { CONSENT_HEADERS, deleteConfirmPageHTML, deleteMessagePageHTML, tokenConfirmPageHTML, tokenShownPageHTML } from "./pages/mcp-consent";
import { DEFAULT_BRAND, brandOfHost, linkSite } from "../platform/brand";
import { BILLING_PATH, billingUrl, pricingUrl } from "./mcp-chatgpt";
import { BILLING_PAGE_HEADERS, billingCompanyHTML, billingMessageHTML, billingPageHTML, billingV3HTML } from "../capabilities/payments/pages/billing";
import { financesCsv, financesOf, ownedCompanies, ownedCompany, type FinCompany } from "../capabilities/payments/finances";
import { paymentsSummary } from "../capabilities/payments/stripe-connect";
import { AGENT_SPEND, setSpendLimit, spendLimits } from "../capabilities/payments/agent-spend";
import { billingState, statementOf } from "../capabilities/payments/billing-cycle";
import { prevMonth } from "../capabilities/payments/builder-share";
import { walletStripe } from "../capabilities/payments/wallet-stripe";
import { clearOnboarding, createCompanyArgs, onboardingStep, pendingOnboarding } from "../platform/onboarding";
import { checkPlacement, effectiveParents, placementRows, savePlacement } from "../platform/company-tree";
import { WALLET_TOOLS, WALLET_TOOL_NAMES, runWalletTool } from "../capabilities/payments/wallet-tools";
import { MEMBERS_SEATS_TEXT, MEMBERS_SEATS_TEXT_CHATGPT, MEMBERS_TOOL, runMembersTool } from "./mcp-members";
import { DOMAINS_TOOL, runDomainsTool } from "./mcp-domains";
import { MOVE_TOOL, runMoveTool } from "./mcp-move";
import { ROLE_NOTE, accessSql, roleSql, withMembers, type Role } from "../platform/members";
import type { Company, Env } from "../platform/types";
import { PLAN_PRICE, TRIAL_DAYS, TRIAL_UNLOCKS, isPaywallFeature, planOffer, planState, recordFunnel, subscribeLink, trialLink, trialUsedOf } from "../platform/paywall";

export const SESSION_HEADER = "Mcp-Session-Id";
export const DELETE_LINK_PATH = "/mcp/delete/";
export const DELETE_LINK_TTL_MS = 15 * 60_000;
/** New sessions per grant and day (more: answered without a session) */
const SESSIONS_PER_DAY = 500;
/** createCompany per user and day */
export const NEW_COMPANIES_PER_DAY = 10;
/** deleteCompany links per grant and day */
const DELETE_LINKS_PER_DAY = 20;
/** Checkout sessions the trial link (/billing?start=trial) makes per founder and day */
export const TRIAL_LINK_CHECKOUTS_PER_DAY = 20;
const SESSION_ID = /^mcps_[A-Za-z0-9_-]{43}$/;
const DELETE_TOKEN = /^opdl_[A-Za-z0-9_-]{43}$/;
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

/** Who acts on a company, for an McpCaller (members.ts): the role, the
 *  owner, and the caller's email when they aren't the owner (the log). */
export async function actingAs(db: D1Database, userId: string, c: McpCompany): Promise<{ role: Role; ownerId: string; actor?: string; who?: string }> {
  // The owner: no query (the company DO knows their email: the proposer of
  // their cards; audit.ts reads it in the background)
  if (c.role === "owner") return { role: c.role, ownerId: c.owner_id };
  const u = await db.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<{ email: string | null }>().catch(() => null);
  return { role: c.role, ownerId: c.owner_id, ...(u?.email ? { actor: u.email, who: u.email } : {}) };
}

/** The user's company a new session starts on: the latest used one that is
 *  paid and active, else the latest usable one (free plan: all; on a plan:
 *  the inactive ones last), their own before others' on a tie, else null.
 *  Companies they are in as a member count too (paid: on the owner's plan).
 *  Pricing v3 (`v3`): no plan tiers, every company is active
 *  (company.active is an old slot flag): their own, latest used first. */
export async function defaultCompany(db: D1Database, userId: string, v3 = false): Promise<McpCompany | null> {
  const tier = v3 ? "" : `CASE WHEN b.subscription_status = 'active' THEN (CASE WHEN c.active = 1 THEN 0 ELSE 2 END) ELSE 1 END, `;
  const order = `ORDER BY ${tier}(c.user_id = ?1) DESC,
                 COALESCE(c.last_used_at, c.created_at) DESC, c.created_at DESC, c.id
        LIMIT 1`;
  return withMembers(
    () => db.prepare(`SELECT ${COMPANY_COLUMNS} FROM "company" c LEFT JOIN user_billing b ON b.user_id = c.user_id WHERE ${accessSql("?1")} ${order}`).bind(userId).first<McpCompany>(),
    () => db.prepare(`SELECT ${OWNER_COLUMNS} FROM "company" c LEFT JOIN user_billing b ON b.user_id = c.user_id WHERE c.user_id = ?1 ${order}`).bind(userId).first<McpCompany>()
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
export async function startSession(db: D1Database, grant: Grant, v3 = false): Promise<{ id: string | null; company: McpCompany | null }> {
  if (!(await reserveDailyLimit(db, `mcp_session:${grant.id}`, SESSIONS_PER_DAY))) return { id: null, company: (await requestCompany(db, grant, null, v3)).company };
  // An eval run's grant stays on its eval company (isEvalGrant)
  const company = isEvalGrant(grant) ? await companyAccess(db, grant.user_id, grant.company_id) : await defaultCompany(db, grant.user_id, v3);
  const now = new Date().toISOString();
  const id = randomToken("mcps_");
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
 *  (deleted, handed over, removed: forgetMcpCompany marks it lost) stays
 *  stored, and lost says so: reads work on the default choice, and mcp.ts
 *  refuses a write without company, in every chat that meant it, until a
 *  new choice (switchCompany; connectionDefault for the connection). */
export async function requestCompany(
  db: D1Database,
  grant: Grant,
  session: { hash: string; companyId: string | null } | null,
  v3 = false
): Promise<{ company: McpCompany | null; lost: boolean }> {
  // An eval run's grant: only its eval company, no fallback (isEvalGrant)
  if (isEvalGrant(grant)) return { company: await companyAccess(db, grant.user_id, grant.company_id), lost: false };
  const want = session ? session.companyId : grant.company_id;
  const owned = await companyAccess(db, grant.user_id, want);
  if (owned) return { company: owned, lost: false };
  const company = await defaultCompany(db, grant.user_id, v3);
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

/** The connection's company: what requests without a session work on, in
 *  every chat on the connection (switchCompany with connectionDefault, the
 *  first company of a connection without one, or its company was lost). */
async function setConnectionCompany(db: D1Database, grant: Grant, companyId: string | null): Promise<void> {
  await db.prepare(`UPDATE mcp_grant SET company_id = ? WHERE id = ?`).bind(companyId, grant.id).run();
  grant.company_id = companyId;
}

/** Without a session: calls without company stay on the connection's
 *  company (stays); this chat passes company for the one it asked for. */
function sessionlessNote(c: Pick<McpCompany, "id" | "name">, stays: McpCompany, lost = false): string {
  const now = lost
    ? "The company this connection worked on is gone: changes without company are refused in every chat on it until switchCompany with connectionDefault: true"
    : `Calls without company still work on "${stays.name}" (${stays.slug})`;
  return `${now}: this chat has no MCP session (protocol 2026-07-28 has none), and every chat on this connection shares that company. Pass company "${c.id}" (its id, which stays when the slug changes) to every company tool call for "${c.name}".`;
}

// ---------- Tools ----------

const ACCOUNT_TOOLS: McpToolDef[] = [
  {
    name: "listCompanies",
    description:
      "The founder's companies: id, slug, name, whether each is active and paid, which one this session works on (current) and under (the slug of the company the founder put it under: updateCompany parent). Also the plan: subscribed or free, how many companies it covers, when the next swap of active companies is possible.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "switchCompany",
    description:
      "Work on another of the founder's companies from now on in this MCP session: every company tool after this acts on it; other chats keep theirs. company: its slug or id (listCompanies). A chat without a session (protocol 2026-07-28) keeps the connection's company for calls without company: pass company to each call instead. connectionDefault: true also makes it the connection's company, for every chat on it without a session: only when the founder asks for that.",
    inputSchema: {
      type: "object",
      properties: {
        company: { type: "string", description: "Slug or id" },
        connectionDefault: { type: "boolean", description: "Also the connection's company, for every chat on it (only when the founder asks)" }
      },
      required: ["company"],
      additionalProperties: false
    }
  },
  {
    name: "createCompany",
    description:
      'Create a new company for the founder; this MCP session works on it from then on (other chats keep theirs; a chat without a session passes its id as company to each call). method "idea" (text: the founder\'s idea), "existing" (text: the business they already run, with its website if there is one) or "surprise" (link: optional, a page about the founder). Ask the founder first, unless whoami has their choice (onboarding): then use it as it is. Nothing runs by itself afterwards (no setup tasks, no routines): give it a name, slug and description (updateCompany) and put its website (apps/site/) with a sign-up form live first (the start-my-business skill), then work out the business with the founder. Building it for someone else (a client, a friend): parent (the founder\'s agency company) shows it under that one on their own dashboard; when it is ready, members invite with role owner and their email hands it over in one step (they accept, signed in; the founder stays an admin). On a paid plan with every company slot taken the new company is inactive: see activateCompany and billing.',
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["idea", "existing", "surprise"] },
        text: { type: "string", description: '"idea" and "existing": the founder\'s words' },
        link: { type: "string", description: '"surprise": a page about the founder (optional)' },
        parent: { type: "string", description: "Optional: another company of the founder's (id or slug) to show the new one under on their own dashboard, e.g. their agency's for a client's company" }
      },
      required: ["method"],
      additionalProperties: false
    }
  },
  {
    name: "activateCompany",
    description:
      "Make one of the founder's companies active under their paid plan (it covers a number of companies; the others are inactive: their sites and apps stay online, but app crons pause and the Company plan's tools refuse). With a free slot it just becomes active. With none, replace names an active company to pause in its place: possible once a day. On the free plan every company is usable already.",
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
      'The founder\'s OpenPolsia subscription (not the company\'s own Stripe). action "subscribe": a Stripe Checkout link to subscribe (count: companies the plan covers, default 1). "portal": a link to Stripe\'s billing portal (card, invoices, cancel). "companies": a link to Stripe\'s page where the founder changes how many companies the plan covers (only with a subscription; count: the number they asked for, shown in the answer). Every action only makes a link: give it to the founder. Paying and changing the plan happen on Stripe\'s own pages, never here. Every answer has settings: the founder\'s billing page at /billing on this site (a stable link to bookmark: the plan and Subscribe, or Stripe\'s portal). When the founder asks about billing, payment, invoices, their card or the plan, give them that link (or the action\'s).',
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
      "The agents connected to the founder's OpenPolsia account (this one included, marked current): id, client, when connected and last used. Each reaches all the founder's companies.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "revokeConnection",
    description:
      "Disconnect an agent from the founder's account (id from listConnections): its access stops at once. Only when the founder asks. Revoking this connection (current) ends your own access: the founder has to connect again.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "From listConnections" } }, required: ["id"], additionalProperties: false }
  },
  {
    name: "deleteCompany",
    description: `Ask to delete one of the founder's companies (slug or id). Nothing is deleted here: the answer is a confirm link for the founder, one use, ${DELETE_LINK_TTL_MS / 60_000} minutes. They open it signed in to OpenPolsia, type the company's name and click Delete. It can't be undone: its documents, apps and their data, repos, files, secrets, domains and email go.`,
    inputSchema: { type: "object", properties: { company: { type: "string", description: "Slug or id" } }, required: ["company"], additionalProperties: false }
  },
  {
    name: "connectionToken",
    description: `For an app or agent platform that can't sign in (OAuth) and only takes a fixed header, e.g. Genspark, Taskade, Vapi, Retell: a one-use link (${TOKEN_LINK_TTL_MS / 60_000} minutes) for the founder. They open it signed in and click Create; the page shows the server URL and the header "Authorization: Bearer <token>" once. The token reaches the founder's whole account for a year, or until revokeConnection. Only when the founder asks for it; never ask for the token in the chat.`,
    inputSchema: { type: "object", properties: { label: { type: "string", description: "The app it is for, e.g. Genspark (1-40 characters)" } }, required: ["label"], additionalProperties: false }
  },
  {
    name: "exportAccount",
    description: `Email the founder a copy of their account's data (their right of access and portability): one JSON file with the account, its sign-ins, connections and their tool-call log, the plan, invoices, the wallet, and every company they own (settings, domains, team, files list, apps, repos, documents, email metadata, cards, activity, ads, phone). Secrets, tokens and email bodies are left out. The download link goes only to the founder's own email address (never to you) and works ${EXPORT_TTL_MS / 86400_000} days. ${EXPORTS_PER_DAY} a day. Only when the founder asks.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "deleteAccount",
    description: `When the founder asks to delete their whole account. Nothing is deleted here: we email them a confirm link (only to their own address, never to you; ${ACCOUNT_DELETE_TTL_MS / 60_000} minutes); they open it signed in, type their email address and click Delete. That deletes every company they own as deleteCompany does, takes them out of others' teams, ends the plan at the end of its paid period and refunds unused wallet credit; invoices are kept 7 years. blockers: what stops it now (a running ad campaign, a failed payment): help the founder clear those first. Suggest exportAccount before.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  // The usage wallet (wallet-tools.ts)
  ...WALLET_TOOLS,
  // The company's team: members, invites, ownership transfer (mcp-members.ts)
  MEMBERS_TOOL,
  // The domains bought or moved here, across the founder's companies (mcp-domains.ts)
  DOMAINS_TOOL,
  // One domain, app or repo to another company of the founder's (mcp-move.ts)
  MOVE_TOOL
];

export const ACCOUNT_TOOL_NAMES = ACCOUNT_TOOLS.map((t) => t.name);
/** The account tools; a ChatGPT connection's texts name no billing (mcp.ts
 *  leaves the billing tool itself out for it, mcp-chatgpt.ts). */
export const accountTools = (chatgpt = false, v3 = false): McpToolDef[] =>
  ACCOUNT_TOOLS.map((t) => (v3 && t.name === "setWalletCap" ? setWalletCapV3() : v3 && ACCOUNT_TOOLS_V3[t.name] ? { ...t, ...ACCOUNT_TOOLS_V3[t.name] } : t)).map((t) =>
    chatgpt && t.name === "createCompany"
      ? { ...t, description: t.description.replace(/: see activateCompany and billing\.$/, ": see activateCompany.") }
      : chatgpt && t.name === MEMBERS_TOOL.name
        ? { ...t, description: t.description.replace(MEMBERS_SEATS_TEXT, MEMBERS_SEATS_TEXT_CHATGPT) }
        : { ...t }
  );

/** Pricing v3 (pricing.ts): the account tools whose words change (no plan,
 *  no slots, no trial). */
const ACCOUNT_TOOLS_V3: Record<string, Partial<McpToolDef>> = {
  createCompany: {
    description:
      'Create a new company for the founder and switch this session to it. method "idea" (text: the founder\'s idea), "existing" (text: the business they already run, with its website if there is one) or "surprise" (link: optional, a page about the founder). Ask the founder first, unless whoami has their choice (onboarding): then use it as it is. Nothing runs by itself afterwards (no setup tasks, no routines): give it a name, slug and description (updateCompany) and put its website (apps/site/) with a sign-up form live first (the start-my-business skill), then work out the business with the founder. For a client: parent (the founder\'s agency company) shows it under that one on their own dashboard. Companies are free and unlimited.'
  },
  activateCompany: {
    description: "Companies are free and every company is active: there are no plan slots. Kept for older chats; it changes nothing."
  },
  billing: {
    description:
      'The founder\'s OpenPolsia billing (not the company\'s own Stripe). Companies are free: there is no plan to subscribe to. action "portal": a link to Stripe\'s billing portal (invoices, the card, an old subscription still running). The card and money limits: topUpLink (saveCard), autoRecharge, setWalletCap, wallet. Every answer has settings: the founder\'s billing page at /billing on this site (card, auto-recharge, limits).'
  }
};

/** Stripe for billing, replaced in the checks (no network there). */
export const billingApi = {
  customer: createOrGetCustomer,
  checkout: createCheckoutSession,
  portal: createPortalSession,
  subscriptionUpdate: createSubscriptionUpdateSession,
  subscriptions: customerSubscriptions
};

/** Where a founder without a plan (on our side) goes to subscribe: Stripe's
 *  billing portal when Stripe still has a live subscription of theirs (no
 *  second subscription), else Checkout, with the 3-day trial only for a
 *  founder who never had a subscription or a trial (ours and Stripe's,
 *  ended ones included: one trial per founder). */
export async function checkoutFor(env: Env, userId: string, email: string, count: number, returnUrl: string): Promise<{ url: string; portal: boolean; trial: boolean }> {
  const customer = await billingApi.customer(env, userId, email);
  const subs = await billingApi.subscriptions(env, customer);
  if (subs.live) return { url: await billingApi.portal(env, customer, returnUrl), portal: true, trial: false };
  const trial = !subs.any && !(await trialUsedOf(env.DB, userId));
  return { url: await billingApi.checkout(env, customer, count, returnUrl, { trial }), portal: false, trial };
}

const answer = (v: unknown, isError = false): McpCallAnswer => ({ content: [{ type: "text", text: JSON.stringify(v, null, 1) }], isError });
const fail = (error: string, extra: Record<string, unknown> = {}) => answer({ error, ...extra }, true);
const companyView = (c: McpCompany) => ({ id: c.id, slug: c.slug, name: c.name });

/** A tool that works inside a company, called while the user has none. */
export const noCompanyAnswer = (): McpCallAnswer =>
  fail("The founder has no company yet. Create one with createCompany (ask the founder for the idea first).");

/** whoami without a company; with the first company the founder chose
 *  when they connected (onboarding.ts), what to do now. */
async function whoamiWithoutCompany(env: Env, state: McpState): Promise<McpCallAnswer> {
  const user = await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(state.grant.user_id).first<{ email: string | null }>();
  const chosen = await pendingOnboarding(env.DB, state.grant.user_id);
  return answer({
    company: null,
    founder: { email: user?.email ?? null },
    connection: { client: state.grant.client_name, access: "full" },
    ...(chosen
      ? {
          onboarding: { ...createCompanyArgs(chosen), chosenAt: chosen.at },
          doNow: onboardingStep(chosen),
          workingOn: "No company yet: make it now from onboarding (doNow)."
        }
      : { workingOn: "No company yet. createCompany makes one (ask the founder for the idea first); listCompanies shows companies made elsewhere." }),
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
  const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as { mcpAccountNote(what: string): Promise<void> };
  await stub.mcpAccountNote(what).catch((e) => console.log("mcp account note failed", String(e).slice(0, 120)));
}

async function founder(env: Env, userId: string): Promise<{ id: string; email: string; name: string | null } | null> {
  const u = await env.DB.prepare(`SELECT id, email, name FROM "user" WHERE id = ?`).bind(userId).first<{ id: string; email: string; name: string | null }>();
  return u && u.email ? u : null;
}

/** createCompany's plan line for a usable company: on the free plan what
 *  that means and where to upgrade (ChatGPT: the pricing page, no billing
 *  link), said to the founder once the website is live; on a paid plan
 *  with a free slot: covered. */
function newCompanyPlan(subscribed: boolean, state: McpState, trialUsed = false, price = PLAN_PRICE): Record<string, unknown> {
  if (subscribed) return { name: "covered", means: "The founder's Company plan covers it." };
  const means = "Free plan: a static website (its sign-up form saves sign-ups) and one static app, apps' use up to $1 a month, 20 emails a day.";
  if (state.chatgpt) return { name: "free", means, plans: pricingUrl(state.origin) };
  // One trial per founder: after one, the plan itself
  return trialUsed
    ? {
        name: "free",
        means,
        subscribe: { ...planOffer(state.origin, true, undefined, price), unlocks: TRIAL_UNLOCKS },
        next: "First the website live on the free plan. Then, in the same session, propose the next step the business needs (payments, its own domain, an app with data) and offer the Company plan for it with subscribe.link (their free trial was used)."
      }
    : {
        name: "free",
        means,
        trial: { ...planOffer(state.origin, false, undefined, price), unlocks: TRIAL_UNLOCKS },
        next: "First the website live on the free plan. Then, in the same session, propose the next step the business needs (payments, its own domain, an app with data) and offer the trial for it with trial.link."
      };
}

/** Pricing v3's plan line (listCompanies, createCompany): companies are
 *  free; the card gate, the allowance, and a subscription still running. */
async function v3Plan(env: Env, userId: string, subscribed: boolean): Promise<Record<string, unknown>> {
  const [auto, allowance] = await Promise.all([autoChargeOf(env.DB, userId), allowanceOf(env.DB, userId)]);
  return {
    name: "free",
    means: `Companies are free and unlimited. Apps' use: $${allowance.usd} a month free for the whole account, then from the usage wallet at cost + 10%.`,
    autoCharge: { ready: auto.ready, card: auto.card },
    ...(subscribed ? { subscription: "An old Company plan subscription still runs until the end of its paid period." } : {}),
    ...(auto.ready ? {} : { next: `Worker apps, phone, ads and email on an own domain need a card: ask the founder once, early. ${CARD_HOW}` })
  };
}

/** One of the account tools, or null when name isn't one (whoami without
 *  a company is answered here too). state.company follows a switch. */
export async function runAccountTool(env: Env, waitUntil: (p: Promise<unknown>) => void, state: McpState, name: string, a: Record<string, any>): Promise<McpCallAnswer | null> {
  const db = env.DB;
  const userId = state.grant.user_id;
  // A plan answer: ChatGPT's points to the pricing page, never to billing
  const planHint = (others: string, chatgpt: string) => (state.chatgpt ? chatgpt.replace("<pricing>", pricingUrl(state.origin)) : others.replace("<billing>", billingUrl(state.origin)));
  if (name === "whoami" && !state.company) return whoamiWithoutCompany(env, state);
  if (!ACCOUNT_TOOL_NAMES.includes(name)) return null;
  const argSchema = ACCOUNT_TOOLS.find((t) => t.name === name)!.inputSchema as ArgsSchema;
  if (Object.keys(a).some((k) => !Object.prototype.hasOwnProperty.call(argSchema.properties || {}, k))) return fail(argsHelp(name, argSchema, a));
  // An eval run's grant stays on its eval company: a company made here
  // wouldn't be an eval company (its mail would really go out), and a
  // company named in the call must be its own
  if (isEvalGrant(state.grant)) {
    if (name === "switchCompany" || name === "createCompany" || name === "domains" || name === "move") return fail("This is an eval run's connection: it works only on its eval company.");
    for (const ref of [a.company, a.replace]) {
      if (ref === undefined || ref === null) continue;
      const c = await findCompany(db, userId, ref);
      if (!c || c.id !== state.grant.company_id) return notFound(ref);
    }
  }
  if (name === MEMBERS_TOOL.name) return runMembersTool(env, waitUntil, state, a);
  if (name === DOMAINS_TOOL.name) return runDomainsTool(env, state, a);
  if (name === MOVE_TOOL.name) return runMoveTool(env, state, a);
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
      const plan = await getPlan(env, userId);
      // Each with the caller's role, on its owner's plan (a member's company
      // is on its owner's plan, not the member's); their own first
      const order = `ORDER BY (c.user_id = ?1) DESC, COALESCE(c.last_used_at, c.created_at) DESC, c.created_at DESC`;
      const ownerPlan = `(SELECT subscription_status FROM user_billing WHERE user_id = c.user_id) = 'active' AS owner_subscribed`;
      type Row = McpCompany & { owner_subscribed: number | null };
      const { results } = await withMembers(
        () => db.prepare(`SELECT ${COMPANY_COLUMNS}, ${ownerPlan} FROM "company" c WHERE ${accessSql("?1")} ${order}`).bind(userId).all<Row>(),
        () => db.prepare(`SELECT ${OWNER_COLUMNS}, ${ownerPlan} FROM "company" c WHERE c.user_id = ?1 ${order}`).bind(userId).all<Row>()
      );
      // Where the founder put each one (company-tree.ts): the parent's slug
      const all = results ?? [];
      const parents = effectiveParents(await placementRows(db, userId), new Set(all.map((c) => c.id)));
      const slugOf = new Map(all.map((c) => [c.id, c.slug]));
      return answer({
        // (an eval run's grant: only its eval company)
        companies: all.filter((c) => !isEvalGrant(state.grant) || c.id === state.grant.company_id).map((c) => ({
          ...companyView(c),
          ...(parents.has(c.id) ? { under: slugOf.get(parents.get(c.id)!) } : {}),
          active: plan.free || !(c.owner_subscribed && c.active !== 1),
          ...(plan.free ? {} : { paid: !!c.owner_subscribed && c.active === 1 }),
          current: c.id === state.company?.id,
          // Someone else's company: the caller's role there (members)
          ...(c.role !== "owner" ? { role: c.role } : {})
        })),
        plan: plan.free
          ? await v3Plan(env, userId, plan.subscribed)
          : plan.subscribed
          ? { subscribed: true, companiesCovered: plan.count, nextSwapAt: nextSwitchAt(plan), ...(state.chatgpt ? {} : { settings: billingUrl(state.origin) }) }
          : { subscribed: false, note: planHint("Free plan: every company is usable, within the free plan's limits. The founder's billing page: <billing> (billing subscribe gives a Checkout link).", "Free plan: every company is usable, within the free plan's limits. The plans: <pricing>.") },
        workingOn: state.company ? state.company.slug : null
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
      // Without a session and without connectionDefault: calls without
      // company stay where they were (on a lost company: refused for changes)
      const stays = !state.sessionHash && !forConnection && state.company && (state.lost || state.company.id !== c.id) ? state.company : null;
      if (!stays) state.company = c;
      const plan = await getPlan(env, c.owner_id || userId);
      return answer({
        company: companyView(c),
        ...(c.role !== "owner" ? { role: c.role, roleNote: ROLE_NOTE[c.role] } : {}),
        workingOn: state.sessionHash
          ? `From now on this session works on "${c.name}"; other chats keep their company.${forConnection ? ` Calls without company from chats on this connection without a session work on it too.` : ""}`
          : stays
            ? sessionlessNote(c, stays, state.lost)
            : `Calls without company from every chat on this connection without a session work on "${c.name}" now.`,
        companyArgument: state.sessionHash
          ? "A company tool's company argument (slug or id) still picks another company for that call only."
          : `To be sure, pass company "${c.id}" (its id, which stays when the slug changes) to each company tool call.`,
        ...(isInactive(plan, c)
          ? {
              inactive:
                c.role !== "owner"
                  ? "Not covered by its owner's plan right now: only the owner can change that."
                  : planHint("Not covered by the founder's plan right now: activateCompany, or billing companies.", "Not covered by the founder's plan right now: activateCompany (the plans: <pricing>).")
            }
          : {})
      });
    }

    case "createCompany": {
      const method = a.method;
      const text = typeof a.text === "string" ? a.text.trim() : "";
      const link = typeof a.link === "string" ? a.link.trim() : "";
      if (method !== "idea" && method !== "existing" && method !== "surprise") return fail('method must be "idea", "existing" or "surprise", e.g. createCompany {"method": "idea", "text": "<the founder\'s idea in their words>"}.');
      if ((method === "idea" || method === "existing") && !text) return fail(`method "${method}" needs the argument text (the founder's words), e.g. createCompany {"method": "${method}", "text": "<${method === "idea" ? "the idea" : "the business and its website"} in their words>"}.`);
      if (text.length > 2000 || link.length > 500) return fail("text: at most 2,000 characters; link: at most 500.");
      if (link && !/^https?:\/\/\S+$/i.test(link)) return fail("link: an http(s) address.");
      // Under another company of theirs (company-tree.ts): checked before it is made
      if (a.parent !== undefined && a.parent !== null && typeof a.parent !== "string") return fail("parent: the id or slug of another company of the founder's.");
      const placed = a.parent ? await checkPlacement(db, userId, null, a.parent) : null;
      if (placed && "error" in placed) return fail(placed.error);
      const user = await founder(env, userId);
      if (!user) return fail("The founder's account couldn't be read. Try again in a minute.");
      const paid = await isPaidAccount(db, userId);
      if (!(await reserveDailyLimit(db, `mcp_new_company:${userId}`, dailyLimit(NEW_COMPANIES_PER_DAY, paid)))) {
        return fail(`Limit: ${NEW_COMPANIES_PER_DAY} new companies a day. Try again tomorrow (UTC).${payLifts(state.origin, state.chatgpt)}`);
      }
      // Made over firmkit.cc: a Firmkit company, whatever host the founder
      // signed up on; over openpolsia.com: the founder's brand, as before
      const site = linkSite(state.origin).brand;
      const made = await createCompanyRecord(env, user, method === "idea" ? "describe" : method, method === "surprise" ? link || undefined : text, site.id === DEFAULT_BRAND.id ? undefined : site.id);
      const c: McpCompany = { id: made.id, name: made.name, slug: made.slug, active: made.active, role: "owner", owner_id: userId };
      const under = placed?.parent ? await savePlacement(db, userId, c.id, placed.parent.id).catch((e) => ({ error: String(e).slice(0, 120) })) : null;
      // The first company the founder chose when they connected is made now
      await clearOnboarding(db, userId).catch((e) => console.error("onboarding not cleared", String(e).slice(0, 120)));
      // This session only (a new session starts on it: the latest made);
      // without a session, the connection's company only when it had none
      if (state.sessionHash) await setSessionCompany(db, state.sessionHash, c.id);
      else if (!state.company) await setConnectionCompany(db, state.grant, c.id);
      const stays = state.sessionHash ? null : state.company;
      if (!stays) state.company = c;
      const plan = await getPlan(env, userId);
      return answer({
        company: companyView(c),
        ...(placed?.parent ? (under && "error" in under ? { parentError: `Not put under "${placed.parent.name}": ${under.error}` } : { parent: { id: placed.parent.id, name: placed.parent.name, slug: placed.parent.slug } }) : {}),
        workingOn: state.sessionHash
          ? "This session works on it now; other chats keep their company."
          : stays
            ? sessionlessNote(c, stays, state.lost)
            : "Calls without company from this connection work on it now (it had no company).",
        next: "No setup runs by itself. Now the start-my-business skill, step \"Live in minutes\": updateCompany (name, slug, description), then the website in apps/site/ with its sign-up form, tested and live. Then work out the business with the founder.",
        ...(plan.free
          ? { plan: await v3Plan(env, userId, plan.subscribed) }
          : isInactive(plan, c)
          ? { inactive: planHint("The founder's plan covers no more companies: activateCompany (with replace), or billing companies.", "The founder's plan covers no more companies: activateCompany (with replace). The plans: <pricing>.") }
          : { plan: newCompanyPlan(plan.subscribed, state, !plan.subscribed && (await trialUsedOf(db, userId)), plan.subscribed ? PLAN_PRICE : await planPriceText(env)) })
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
      const c = await ownedOrRefusal(db, userId, a.company, "make it active (it is on the owner's plan)");
      if (isAnswer(c)) return c;
      // Pricing v3: no slots, every company is active
      if (pricingV3On(env)) return answer({ company: companyView(c), active: true, note: NO_SLOTS });
      let replaceId: string | undefined;
      if (a.replace !== undefined) {
        const r = await ownedOrRefusal(db, userId, a.replace, "pause it");
        if (isAnswer(r)) return r;
        replaceId = r.id;
      }
      const r = await activateCompany(env, userId, c.id, replaceId);
      if (!r.ok) {
        if (r.needsReplace) {
          const { results } = await db.prepare(`SELECT slug FROM "company" WHERE user_id = ? AND active = 1`).bind(userId).all<{ slug: string }>();
          return fail(planHint("The plan's companies are all active. Name one to pause with replace, or billing companies gives the founder a link to add one.", "The plan's companies are all active. Name one to pause with replace (the plans: <pricing>)."), { active: (results ?? []).map((x) => x.slug) });
        }
        return fail(r.error, r.nextSwitchAt ? { nextSwitchAt: r.nextSwitchAt } : {});
      }
      if (r.swapped && r.pausedCompanyId) {
        await note(env, r.pausedCompanyId, `paused this company to make ${noteValue(c.name)} active`);
      }
      if (r.swapped || c.active !== 1) await note(env, c.id, "made this company active");
      return answer({ company: companyView(c), active: true, ...(r.pausedCompanyId ? { paused: r.pausedCompanyId } : {}) });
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
      const plan = await getPlan(env, userId);
      // Pricing v3: no plan to subscribe to or resize; the portal stays (invoices, a subscription still running)
      if (plan.free && action !== "portal") {
        return no(`There is no plan any more: companies are free. ${CARD_HOW} The portal (billing portal) has invoices and a subscription that is still running.`);
      }
      if (action === "subscribe") {
        if (plan.subscribed) return no("The founder is subscribed already: billing portal (card, invoices), or billing companies to change the number of companies.");
        // A failed payment: fix the card, never a second subscription
        const status = (await planState(db, userId, null).catch(() => null))?.status;
        if (status === "past_due" || status === "unpaid") return no("The founder's last payment failed: billing portal gives them the link to update their card.");
        const c = await checkoutFor(env, userId, user.email, count ?? 1, returnUrl);
        if (c.portal) return ok({ url: c.url, note: "Stripe still has a subscription of the founder's (a payment may be due): give them this link to Stripe's billing portal. No second subscription." });
        waitUntil(recordFunnel(db, userId, "checkout"));
        return ok({
          url: c.url,
          trial: c.trial,
          note: c.trial
            ? `Give the founder this link: Stripe's own checkout page, with a ${TRIAL_DAYS}-day free trial (card at checkout; nothing is charged if they cancel within ${TRIAL_DAYS} days).`
            : `Give the founder this link: Stripe's own checkout page for the Company plan, ${await planPriceText(env)}, charged at checkout (their free trial was used).`
        });
      }
      if (action === "portal") {
        const customer = await billingApi.customer(env, userId, user.email);
        const url = await billingApi.portal(env, customer, returnUrl);
        return ok({ url, note: "Give the founder this link: Stripe's billing portal." });
      }
      // companies: a link only. The founder picks the number and confirms on
      // Stripe's page; the webhook syncs the plan (stripe.ts)
      if (!plan.subscribed) return no("No subscription yet: billing subscribe gives the founder a link (count sets the number of companies).");
      const sub = await db.prepare(`SELECT stripe_subscription_id FROM user_billing WHERE user_id = ?`).bind(userId).first<{ stripe_subscription_id: string | null }>();
      if (!sub?.stripe_subscription_id) return no("No subscription found. billing portal shows the founder's billing.");
      // A slot they add goes to this session's company when it is inactive
      await setPreferredActivation(env, userId, state.company?.id ?? null);
      const customer = await billingApi.customer(env, userId, user.email);
      const url = await billingApi.subscriptionUpdate(env, customer, sub.stripe_subscription_id, returnUrl);
      return ok({
        url,
        companiesCovered: plan.count,
        note: `Give the founder this link: Stripe's own page to change the number of companies${count ? ` (they asked for ${count})` : ""}. They pick it and confirm there; Stripe charges or credits the difference. Nothing changes until they do.`
      });
    }

    case "connectionToken": {
      const label = typeof a.label === "string" ? a.label.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff<>"]/g, "").trim().slice(0, 40) : "";
      if (!label) return fail("label: the app the token is for, e.g. Genspark.");
      if (!(await reserveDailyLimit(db, `mcp_token_link:${state.grant.id}`, TOKEN_LINKS_PER_DAY))) {
        return fail(`Limit: ${TOKEN_LINKS_PER_DAY} token links a day. Try again tomorrow (UTC).`);
      }
      const token = randomToken("opcl_");
      const now = Date.now();
      await db
        .prepare(`INSERT INTO mcp_token_link (token_hash, grant_id, user_id, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(await hashOf("token", token), state.grant.id, userId, label, new Date(now).toISOString(), now + TOKEN_LINK_TTL_MS)
        .run();
      return answer({
        url: state.origin + TOKEN_LINK_PATH + token,
        label,
        expiresInMinutes: TOKEN_LINK_TTL_MS / 60_000,
        note: `Give the founder this link. They open it signed in and click Create; the page shows the server URL and the header to paste into ${label}. The token is never shown to you. It works ${Math.round(STATIC_TOKEN_TTL_MS / 86400_000)} days, or until revokeConnection.`
      });
    }

    case "exportAccount":
    case "deleteAccount": {
      // An eval run's connection: its user is internal (no address, evals.ts)
      if (isEvalGrant(state.grant)) return fail("This is an eval run's connection: it has no account to export or delete.");
      const r = name === "exportAccount" ? await requestExport(env, userId, state.origin) : await requestDeleteLink(env, userId, state.origin);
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
      if (!(await reserveDailyLimit(db, `mcp_delete_link:${state.grant.id}`, DELETE_LINKS_PER_DAY))) {
        return fail(`Limit: ${DELETE_LINKS_PER_DAY} delete links a day. Try again tomorrow (UTC).`);
      }
      const token = randomToken("opdl_");
      const now = Date.now();
      await db
        .prepare(`INSERT INTO mcp_delete_link (token_hash, grant_id, user_id, company_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(await hashOf("delete", token), state.grant.id, userId, c.id, new Date(now).toISOString(), now + DELETE_LINK_TTL_MS)
        .run();
      await note(env, c.id, `asked to delete this company: a confirm link waits for your click (${DELETE_LINK_TTL_MS / 60_000} minutes)`);
      return answer({
        url: state.origin + DELETE_LINK_PATH + token,
        company: companyView(c),
        expiresInMinutes: DELETE_LINK_TTL_MS / 60_000,
        note: "Give the founder this link. Nothing is deleted until they open it, signed in, type the company's name and click Delete. It works once."
      });
    }
  }
  return null;
}

// ---------- The delete link ----------

const pageOf = (title: string, message: string, status = 200) => new Response(deleteMessagePageHTML(title, message), { status, headers: CONSENT_HEADERS });

/** The company's name as the founder types it: case and outer spaces don't count. */
const sameName = (typed: string, name: string) => typed.trim().toLowerCase() === name.trim().toLowerCase();

/** GET /mcp/delete/<token>: the confirm page for the signed-in founder it
 *  was made for. POST: the click, with the company's name typed; the link
 *  is used then (one use). The connection that made the link must still be
 *  live: a revoked agent's links stop. */
export async function handleDeleteLink(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return pageOf("Not here", "Open the link in your browser.", 405);
  const token = url.pathname.slice(DELETE_LINK_PATH.length);
  if (!DELETE_TOKEN.test(token)) return pageOf("Unknown link", "This delete link doesn't exist. Ask your agent for a new one.", 404);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    if (request.method === "POST") return pageOf("Signed out", "Sign in, then open the link again.", 401);
    return signInRedirect(request, url.pathname);
  }
  const userId = session.user.id;
  const hash = await hashOf("delete", token);
  const now = Date.now();
  const why = async () => {
    const row = await env.DB.prepare(`SELECT user_id, expires_at, used_at FROM mcp_delete_link WHERE token_hash = ?`)
      .bind(hash)
      .first<{ user_id: string; expires_at: number; used_at: number | null }>();
    if (!row || row.user_id !== userId) return pageOf("Unknown link", "This delete link doesn't exist, or it is for another account.", 404);
    if (row.used_at) return pageOf("Link used", "This delete link was used already: each works once.", 410);
    return pageOf("Link expired", `Delete links work ${DELETE_LINK_TTL_MS / 60_000} minutes. Ask your agent for a new one.`, 410);
  };

  const link = await env.DB.prepare(`SELECT grant_id, company_id FROM mcp_delete_link WHERE token_hash = ? AND user_id = ? AND used_at IS NULL AND expires_at > ?`)
    .bind(hash, userId, now)
    .first<{ grant_id: string; company_id: string }>();
  if (!link) return why();
  const grant = await liveGrant(env.DB, link.grant_id);
  if (!grant || grant.user_id !== userId) return pageOf("Connection revoked", "The agent that made this link was disconnected, so the link no longer works.", 410);
  const company = await env.DB.prepare(`SELECT * FROM "company" WHERE id = ? AND user_id = ?`).bind(link.company_id, userId).first<Company>();
  if (!company) return pageOf("Already gone", "This company was deleted already, or it isn't yours.", 404);

  const brand = brandOfHost(url.hostname);
  if (request.method === "GET") return new Response(deleteConfirmPageHTML(company.name, url.pathname, false, brand), { headers: CONSENT_HEADERS });

  // The click: the name must be typed (the link stays usable when it is wrong)
  const body = await request.text().catch(() => "");
  const typed = body.length <= 2000 ? new URLSearchParams(body).get("confirm") ?? "" : "";
  if (!sameName(typed, company.name)) {
    return new Response(deleteConfirmPageHTML(company.name, url.pathname, true, brand), { status: 400, headers: CONSENT_HEADERS });
  }
  // Used at once (one use), only by the founder it was made for
  const used = await env.DB.prepare(
    `UPDATE mcp_delete_link SET used_at = ?1 WHERE token_hash = ?2 AND user_id = ?3 AND used_at IS NULL AND expires_at > ?1 RETURNING company_id`
  )
    .bind(now, hash, userId)
    .first<{ company_id: string }>();
  if (!used) return why();
  await deleteCompanyEverything(env, (p) => ctx.waitUntil(p), company, userId);
  return pageOf(`Deleted ${company.name}`, "The company and everything of it are gone.");
}

// ---------- The connection-token link ----------

/** GET /mcp/token/<link>: the page for the signed-in founder it was made
 *  for. POST (same origin, worker.ts): Create; the link is used then and
 *  the token shown once. The connection that made the link must still be
 *  live. */
export async function handleTokenLink(request: Request, env: Env, url: URL, auth: Auth): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return pageOf("Not here", "Open the link in your browser.", 405);
  const link = url.pathname.slice(TOKEN_LINK_PATH.length);
  if (!TOKEN_LINK.test(link)) return pageOf("Unknown link", "This link doesn't exist. Ask your agent for a new one.", 404);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    if (request.method === "POST") return pageOf("Signed out", "Sign in, then open the link again.", 401);
    return signInRedirect(request, url.pathname);
  }
  const userId = session.user.id;
  const hash = await hashOf("token", link);
  const now = Date.now();
  const row = await env.DB.prepare(`SELECT grant_id, user_id, label, expires_at, used_at FROM mcp_token_link WHERE token_hash = ?`)
    .bind(hash)
    .first<{ grant_id: string; user_id: string; label: string; expires_at: number; used_at: number | null }>();
  if (!row || row.user_id !== userId) return pageOf("Unknown link", "This link doesn't exist, or it is for another account.", 404);
  if (row.used_at) return pageOf("Link used", "This link was used already: each works once. Ask your agent for a new one.", 410);
  if (Number(row.expires_at) <= now) return pageOf("Link expired", `Token links work ${TOKEN_LINK_TTL_MS / 60_000} minutes. Ask your agent for a new one.`, 410);
  const grant = await liveGrant(env.DB, row.grant_id);
  if (!grant || grant.user_id !== userId) return pageOf("Connection revoked", "The agent that made this link was disconnected, so the link no longer works.", 410);
  const brand = brandOfHost(url.hostname);
  if (request.method === "GET") return new Response(tokenConfirmPageHTML(row.label, url.pathname, brand), { headers: CONSENT_HEADERS });
  // The click: used at once (one use), only by the founder it was made for
  const used = await env.DB.prepare(`UPDATE mcp_token_link SET used_at = ?1 WHERE token_hash = ?2 AND user_id = ?3 AND used_at IS NULL AND expires_at > ?1 RETURNING label`)
    .bind(now, hash, userId)
    .first<{ label: string }>();
  if (!used) return pageOf("Link used", "This link was used already: each works once.", 410);
  // The same issuer as /mcp on this host (the token is for that resource)
  const issuer = issuerOf(env, url);
  const made = await createConnectionToken(env.DB, userId, used.label, issuer);
  if (!made) {
    // Not used up: the founder revokes one and opens the same link again
    await env.DB.prepare(`UPDATE mcp_token_link SET used_at = NULL WHERE token_hash = ? AND user_id = ?`).bind(hash, userId).run();
    return pageOf("Too many connections", "Your account has the most connections it can have. Revoke one (listConnections, revokeConnection), then open this link again.", 409);
  }
  return new Response(tokenShownPageHTML(used.label, made.token, resourceOf(issuer)), { headers: CONSENT_HEADERS });
}

// ---------- The billing page ----------

const billingPage = (title: string, message: string, status: number) => new Response(billingMessageHTML(title, message), { status, headers: BILLING_PAGE_HEADERS });
/** On to Stripe (a 303: the POST becomes a GET there), nothing cached, no referrer. */
const toStripe = (url: string) => new Response(null, { status: 303, headers: { Location: url, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });

/** GET and POST /billing (the same-origin check for the POST: worker.ts).
 *  GET: a subscriber goes on to Stripe's billing portal, the free plan
 *  gets its page; POST (Subscribe): Checkout for one company, or the
 *  portal for a founder who subscribed meanwhile. */
export async function handleBillingPage(request: Request, env: Env, url: URL, auth: Auth): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return billingPage("Not here", "Open the page in your browser.", 405);
  // The paywalls' link (paywall.ts): /billing?start=trial or
  // ?start=subscribe (a founder whose trial was used), &from=<feature>
  const from = url.searchParams.get("from");
  const start = url.searchParams.get("start");
  const startTrial = start === "trial" || start === "subscribe";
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
    const back = start === "trial" ? trialLink("", from || undefined) : start === "subscribe" ? subscribeLink("", from || undefined) : BILLING_PATH + (keep.toString() ? `?${keep}` : "");
    return signInRedirect(request, back);
  }
  const userId = session.user.id;
  // Pricing v3: the card, auto-recharge and limits instead of the plan
  if (pricingV3On(env)) return billingV3(request, env, url, { id: userId, email: session.user.email });
  const plan = await getPlan(env, userId);
  // A subscription whose payment failed (past_due, unpaid) has the portal
  // to fix the card, never a second checkout
  const status = plan.subscribed ? "active" : (await planState(env.DB, userId, null).catch(() => null))?.status || "none";
  const hasSubscription = plan.subscribed || status === "past_due" || status === "unpaid";
  // The trial link opened, signed in, on the free plan: straight on to
  // Checkout (a fresh session; a few a day, then the page with its button)
  const straight = request.method === "GET" && startTrial && !hasSubscription && (await reserveDailyLimit(env.DB, `billing_trial_link:${userId}`, TRIAL_LINK_CHECKOUTS_PER_DAY));
  if (request.method === "GET" && startTrial && !hasSubscription) {
    await recordFunnel(env.DB, userId, "checkout", { feature: isPaywallFeature(from) ? from : "" });
  }
  if (request.method === "GET" && !hasSubscription && !straight) {
    return new Response(billingPageHTML(session.user.email, brandOfHost(url.hostname), await trialUsedOf(env.DB, userId), await planPriceText(env)), { headers: BILLING_PAGE_HEADERS });
  }
  if (!env.STRIPE_SECRET_KEY) return billingPage("Billing", "Billing isn't available right now. Try again later.", 503);
  const returnUrl = url.origin + "/dashboard";
  try {
    if (hasSubscription) {
      const customer = await billingApi.customer(env, userId, session.user.email);
      return toStripe(await billingApi.portal(env, customer, returnUrl));
    }
    // Checkout (the trial once per founder), or the portal when Stripe
    // still has a live subscription of theirs
    return toStripe((await checkoutFor(env, userId, session.user.email, 1, returnUrl)).url);
  } catch (e) {
    console.error("billing page: stripe failed", String((e as Error)?.message || e).slice(0, 200));
    return billingPage("Billing", "Stripe isn't available right now. Try again in a minute.", 502);
  }
}

/** /billing under pricing v3 (billing.ts billingV3HTML). GET: the page.
 *  POST (same-origin only, worker.ts; the founder's own click, signed in):
 *  op topup (Stripe's page; the card saved; auto: auto-recharge on with
 *  its defaults), auto (on/off), limits (both limits, up or down: this is
 *  the founder's confirmation), portal (an old subscription's invoices). */
async function billingV3(request: Request, env: Env, url: URL, user: { id: string; email: string }): Promise<Response> {
  const db = env.DB;
  const brand = brandOfHost(url.hostname);
  let done: string | undefined;
  // The founder's money (finances.ts): their own companies only (the
  // payer is the owner); ?company=<slug or id> one of them, ?csv=1 the
  // history as a file. Another's company, or none: not found, as one
  // that doesn't exist.
  let companies: FinCompany[] | undefined;
  if (request.method === "GET") {
    const key = url.searchParams.get("company");
    const csv = url.searchParams.get("csv") === "1";
    companies = await ownedCompanies(db, user.id);
    const company = ownedCompany(companies, key);
    if (key && !company) return billingPage("Billing", "You don't own a company by that name.", 404);
    if (csv) {
      const fin = await financesOf(db, user.id, { companies, company, payments: 5000, months: 24 });
      const name = `billing-${company ? company.slug : "all"}-${new Date().toISOString().slice(0, 10)}.csv`.replace(/[^a-z0-9.-]/gi, "-");
      return new Response(financesCsv(fin), {
        headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" }
      });
    }
    if (company) {
      const since = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
      const [fin, month, all] = await Promise.all([
        financesOf(db, user.id, { companies, company }),
        paymentsSummary(env, company.id, { since }).catch(() => null),
        paymentsSummary(env, company.id).catch(() => null)
      ]);
      const moneyIn = all ? { month: month?.revenue.live ?? [], all: all.revenue.live } : null;
      return new Response(billingCompanyHTML({ email: user.email, fin, moneyIn }, brand), { headers: BILLING_PAGE_HEADERS });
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
        return toStripe(await walletStripe.topUpSession(env, { customer, cents, userId: user.id, saveCard: true, returnUrl: url.origin + "/billing", brand }));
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
      done = f?.get("on") === "1" ? "Auto-recharge is on." : "Auto-recharge is off. Apps with code, phone and ads need it on.";
    } else if (op === "limits") {
      const max = AGENT_SPEND.maxCents / 100;
      const monthly = num("monthly");
      const purchase = num("purchase");
      if (![monthly, purchase].every((n) => Number.isFinite(n) && n >= 0 && n <= max)) return billingPage("Billing", `Limits: from $0 to $${max}.`, 400);
      await setSpendLimit(db, user.id, "month", Math.round(monthly * 100), Date.now(), true);
      await setSpendLimit(db, user.id, "purchase", Math.round(purchase * 100), Date.now(), true);
      done = "Limits saved.";
    } else if (op === "portal") {
      if (!env.STRIPE_SECRET_KEY) return billingPage("Billing", "Billing isn't available right now. Try again later.", 503);
      const customer = await billingApi.customer(env, user.id, user.email);
      return toStripe(await billingApi.portal(env, customer, url.origin + "/billing"));
    } else return billingPage("Billing", "Unknown action.", 400);
  }
  const [w, nums, allowance, limits, state, now, last, sub, monthly, expiring, fin] = await Promise.all([
    walletSettings(db, user.id),
    walletNumbers(db, user.id),
    allowanceOf(db, user.id),
    spendLimits(db, user.id),
    billingState(env, user.id),
    statementOf(db, user.id, new Date().toISOString().slice(0, 7)),
    statementOf(db, user.id, prevMonth()),
    planState(db, user.id, null).catch(() => null),
    monthlyOf(db, user.id),
    expiringView(db, user.id, env),
    financesOf(db, user.id, { companies })
  ]);
  const ask = Number(url.searchParams.get("monthly"));
  const msg = url.searchParams.get("monthly");
  if (!done && msg === "started") done = "Monthly top-up on: Stripe confirms it in a moment.";
  const html = billingV3HTML(
    {
      email: user.email,
      card: w.paymentMethod ? w.card || "saved card" : null,
      autoOn: w.autoOn,
      belowUsd: w.belowCents / 100,
      amountUsd: w.amountCents / 100,
      balanceUsd: nums.balance / 1_000_000,
      allowance: { usd: allowance.usd, usedUsd: allowance.usedUsd },
      purchaseLimitUsd: limits.purchaseCents / 100,
      monthlyLimitUsd: limits.monthCents / 100,
      spentUsd: limits.spentCents / 100,
      maxLimitUsd: AGENT_SPEND.maxCents / 100,
      failed: state?.failedAt ? { at: state.failedAt, graceEndsAt: state.graceEndsAt } : null,
      paused: state?.paused ? state.why : null,
      companies: now.companies,
      statement: last.companies.length || last.earnedUsd ? { month: prevMonth(), costUsd: last.costUsd, earnedUsd: last.earnedUsd, netUsd: last.netUsd } : null,
      subscribed: !!sub && sub.status !== "none" && !!sub.status,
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
      fin
    },
    brand
  );
  return new Response(html, { headers: BILLING_PAGE_HEADERS });
}
