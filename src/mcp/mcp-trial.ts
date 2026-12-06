// The agent-first trial (research/agent-first-trial.md): an agent starts a
// trial company without a human sign-in, and the founder keeps it later
// with one click. Off unless AGENT_TRIAL is "1" (the kill switch).
//
// - POST /trial (no auth, JSON only, so a browser on another site can't
//   send it without a preflight that fails): a placeholder user
//   (trial-<id>@trial.invalid: .invalid never gets email, mail.ts), its
//   company (free tier), an MCP grant (client_id agent-trial) and one
//   access token that ends with the trial (TRIAL_TTL_MS; no refresh
//   token). The answer gives the token, the MCP address with ready setup
//   lines, and the claim link. Limited per IP address (IPv6 /64), per ASN
//   and in all (DAILY_CAPS.agent_trial); a limit reached alerts the owner.
// - On /mcp (mcp.ts) a trial grant gets only TRIAL_TOOLS and claimLink,
//   trial instructions, whoami with the trial, and fewer calls a day.
//   Everything that touches shared reputation or money stays locked until
//   the founder claims it: live apps, domains, email, newsletter, social,
//   Stripe, secrets, repos, routine triggers, cards, other companies.
// - GET /claim/<trialId>.<HMAC>: the founder signs in with Google, sees
//   "Keep <name>?" and clicks (a same-origin POST, worker.ts
//   isCrossSiteWrite). The company moves to them, the trial token is
//   revoked (a claim link sent to someone else gives its maker nothing),
//   and the agent connects again with sign-in.
// - The daily cron deletes trials not claimed in time (expireTrials); the
//   agent_trial row stays for the numbers (trialMetrics, /admin/metrics).
import type { Auth } from "../platform/auth";
import { googleSignInRedirect } from "../platform/auth";
import { DAILY_CAPS, reserveDailyCap, reserveDailyLimit } from "../platform/caps";
import { createCompanyRecord, deleteCompanyEverything } from "../platform/companies";
import { b64url, timingSafeEqual } from "../platform/encode";
import { NEW_COMPANY_ACTIVE_SQL } from "../platform/plan";
import { alertOwner } from "../platform/owner-alert";
import { DEFAULT_BRAND, linkSite } from "../platform/brand";
import { ipLimitKey } from "../capabilities/git/repos-host";
import { cleanName, issueTrialToken, issuerOf, refOf, resourceOf, revokeGrant } from "./mcp-oauth";
import { CONSENT_HEADERS, claimPageHTML, claimMessagePageHTML } from "./pages/mcp-consent";
import type { McpCallAnswer, McpToolDef } from "./mcp-tools";
import type { Env } from "../platform/types";

export const TRIAL_PATH = "/trial";
export const CLAIM_PATH = "/claim/";
/** The grant's client_id: how mcp.ts knows a trial (no OAuth client row) */
export const TRIAL_CLIENT_ID = "agent-trial";
export const TRIAL_DAYS = 7;
export const TRIAL_TTL_MS = TRIAL_DAYS * 86400_000;
/** New trials per IP address (or IPv6 /64) and UTC day */
export const TRIALS_PER_IP = 3;
/** New trials per network (ASN) and UTC day */
export const TRIALS_PER_ASN = 30;
/** tools/call per trial and UTC day (a founder's connection: 3,000) */
export const TRIAL_CALLS_PER_DAY = 1000;
/** The placeholder users' addresses: .invalid never resolves (RFC 2606),
 *  and mail.ts refuses it */
export const TRIAL_EMAIL_DOMAIN = "trial.invalid";
/** Expired trials deleted per cron run */
const EXPIRE_BATCH = 50;
const BODY_MAX = 4000;

/** The kill switch: trials start and work only while AGENT_TRIAL is "1". */
export const trialOn = (env: Pick<Env, "AGENT_TRIAL">): boolean => env.AGENT_TRIAL === "1";
/** A grant made by POST /trial */
export const isTrialGrant = (grant: { client_id: string }): boolean => grant.client_id === TRIAL_CLIENT_ID;

/** What a trial grant may call: building and testing previews, documents,
 *  files, analytics; nothing that sends, goes live, moves money or reaches
 *  the founder's other accounts. Kept short on purpose: a tool not named
 *  here is locked, also one added later. */
export const TRIAL_TOOLS: readonly string[] = [
  // Account (mcp-account.ts): only its own company
  "listCompanies",
  "switchCompany",
  // The company (tools/)
  "whoami",
  "readFile",
  "writeFile",
  "deleteDocuments",
  "listTrash",
  "restoreFromTrash",
  "updateCompany",
  "listTasks",
  "listCards",
  "listSecrets",
  "getAnalytics",
  "shareLinks",
  // Apps: previews only (promoteApp, rollbackApp, copyFile and domains locked)
  "listApps",
  "uploadLink",
  "deployApp",
  "testApp",
  "testAppWrite",
  "appLogs",
  "appUsage",
  "appEmailLog",
  "deleteApp",
  "setAppEnabled",
  "listFiles",
  "deleteFile",
  // MCP apps (mcp-apps.ts): the read-only overview
  "overview"
];
/** updateCompany's arguments a trial may change (not the slug: preview
 *  hosts carry it, so a trial can't pick a misleading one) */
export const TRIAL_UPDATE_COMPANY_ARGS = ["name", "description"];

/** The trial's own tool (mcp.ts lists it only for trial grants). */
export const CLAIM_TOOL: McpToolDef = {
  name: "claimLink",
  // Its own title and hints (mcp-tool-meta.ts lists every founder's tool)
  title: "Claim Link",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description:
    "This connection is an agent trial: the company is the founder's to keep only once they open the claim link (Google sign-in, one click). Answers the link, when the trial ends (unclaimed trials are deleted) and what stays locked until it is claimed. Give the founder the link early, in one line: \"Open this to keep your company\".",
  inputSchema: { type: "object", properties: {}, additionalProperties: false }
};
export const TRIAL_LOCKED =
  "Locked until the founder claims the company: putting apps live and own domains (previews only), email, newsletter and social posts, Stripe and payments, secrets, repos, routine triggers, cards, and creating or deleting companies.";

export interface TrialRow {
  id: string;
  user_id: string;
  company_id: string;
  grant_id: string;
  expires_at: string;
  claimed_at: string | null;
  claimed_by: string | null;
  ended_at: string | null;
}

/** The trial of a grant, or null (the table missing counts as none). */
export async function trialOfGrant(db: D1Database, grantId: string): Promise<TrialRow | null> {
  return db
    .prepare(`SELECT id, user_id, company_id, grant_id, expires_at, claimed_at, claimed_by, ended_at FROM agent_trial WHERE grant_id = ?`)
    .bind(grantId)
    .first<TrialRow>()
    .catch(() => null);
}

/** A trial that may still be used: not claimed, not ended, not expired. */
export const trialOpen = (t: TrialRow | null, now = Date.now()): t is TrialRow => !!t && !t.claimed_at && !t.ended_at && Date.parse(t.expires_at) > now;

// ---------- The claim link ----------

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data))));
}
const CLAIM_TOKEN = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/;

/** The claim token of a trial: its id and an HMAC of it, so the link can be
 *  shown again (claimLink, whoami) without storing it. */
export async function claimToken(env: Pick<Env, "BETTER_AUTH_SECRET">, trialId: string): Promise<string> {
  return `${trialId}.${await hmac(env.BETTER_AUTH_SECRET, "agent-trial-claim\n" + trialId)}`;
}
export const claimUrlOf = async (env: Pick<Env, "BETTER_AUTH_SECRET">, origin: string, trialId: string) => origin + CLAIM_PATH + (await claimToken(env, trialId));

/** The trial id of a claim token, if its HMAC is right; else null. */
export async function trialIdOfClaim(env: Pick<Env, "BETTER_AUTH_SECRET">, token: string): Promise<string | null> {
  const m = CLAIM_TOKEN.exec(token);
  if (!m) return null;
  return timingSafeEqual(token, await claimToken(env, m[1])) ? m[1] : null;
}

/** What the agent is told about its trial (whoami, claimLink, instructions). */
export async function trialView(env: Pick<Env, "BETTER_AUTH_SECRET">, origin: string, t: TrialRow) {
  return {
    claimUrl: await claimUrlOf(env, origin, t.id),
    expiresAt: t.expires_at,
    locked: TRIAL_LOCKED,
    tellFounder: "Give the founder the claim link now, in one line: \"Open this to keep your company (sign in with Google, one click).\" Unclaimed trials are deleted when they end."
  };
}

const answer = (v: unknown, isError = false): McpCallAnswer => ({ content: [{ type: "text", text: JSON.stringify(v, null, 1) }], isError });

/** claimLink's answer. */
export async function claimLinkAnswer(env: Pick<Env, "BETTER_AUTH_SECRET">, origin: string, t: TrialRow): Promise<McpCallAnswer> {
  return answer({ trial: true, ...(await trialView(env, origin, t)) });
}

/** A locked tool, called on a trial: one line and the claim link. */
export async function trialRefusal(env: Pick<Env, "BETTER_AUTH_SECRET">, origin: string, t: TrialRow, what: string): Promise<McpCallAnswer> {
  return answer({ error: `${what} is locked in an agent trial until the founder claims the company.`, claimUrl: await claimUrlOf(env, origin, t.id), locked: TRIAL_LOCKED }, true);
}

/** The instructions' preface for a trial connection (mcp.ts mcpInstructions). */
export function trialInstructions(view: { claimUrl: string; expiresAt: string }): string {
  return `AGENT TRIAL: this connection was started without the founder signing in. It has one trial company on the free plan, until ${view.expiresAt.slice(0, 10)}; unclaimed, it is then deleted. First give the founder the claim link, in one line ("Open this to keep your company: ${view.claimUrl}"): they sign in with Google once and the company is theirs; after that this trial token stops and they connect you again with sign-in (the full access below). Until then only the tools in tools/list work: build, deploy and test previews, documents and files. ${TRIAL_LOCKED} A locked tool answers with the claim link. Where the rest of these instructions name a locked tool, it opens once the company is claimed.`;
}

// ---------- POST /trial ----------

const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex", ...extra } });

/** How to start one (GET /trial, and the 401 hint of /mcp). */
export function trialHint(issuer: string): string {
  return `No browser to sign in? POST ${issuer}${TRIAL_PATH} with Content-Type: application/json (body optional: {"idea": "...", "client": "<your name>"}) starts a trial company with a bearer token; the founder claims it later with one click.`;
}

/** /trial: POST starts a trial, GET says how. 404 while the switch is off. */
export async function handleTrialStart(request: Request, env: Env, url: URL): Promise<Response> {
  if (!trialOn(env)) return json({ error: "not_found" }, 404);
  const issuer = issuerOf(env, url);
  if (request.method === "GET") return json({ start: trialHint(issuer), days: TRIAL_DAYS, locked: TRIAL_LOCKED });
  if (request.method !== "POST") return json({ error: "Use POST" }, 405, { Allow: "GET, POST" });
  // JSON only: a form or text/plain POST from another site's page is no
  // trial (a JSON POST from there needs a preflight, which gets no CORS)
  if (!/^application\/json\b/i.test(request.headers.get("content-type") || "")) return json({ error: "Send Content-Type: application/json (the body may be {})" }, 415);
  const text = await request.text().catch(() => "");
  if (text.length > BODY_MAX) return json({ error: "Body too large" }, 413);
  let body: Record<string, unknown> = {};
  if (text.trim()) {
    try {
      const b = JSON.parse(text);
      if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error();
      body = b;
    } catch {
      return json({ error: "The body must be a JSON object (or empty)" }, 400);
    }
  }
  if (body.idea !== undefined && typeof body.idea !== "string") return json({ error: "idea: a string" }, 400);
  const idea = typeof body.idea === "string" ? body.idea.trim().slice(0, 2000) : "";
  const client = cleanName(body.client, "Agent").slice(0, 60);
  const ref = refOf(url);

  // Limits: per IP address (IPv6 /64), per network, in all
  const db = env.DB;
  if (!(await reserveDailyLimit(db, await ipLimitKey(request.headers.get("cf-connecting-ip"), "trial_ip"), TRIALS_PER_IP))) {
    return json({ error: `Limit: ${TRIALS_PER_IP} trials a day from one address. Ask the founder to sign in instead: ${issuer}/mcp with OAuth.` }, 429, { "Retry-After": "3600" });
  }
  const asn = Number((request as { cf?: { asn?: unknown } }).cf?.asn);
  if (Number.isInteger(asn) && asn > 0 && !(await reserveDailyLimit(db, `trial_asn:${asn}`, TRIALS_PER_ASN))) {
    await alertOwner(env, `agent_trial_asn:${asn}`, "Agent trials: one network reached its daily limit", `<p>Network AS${asn} started ${TRIALS_PER_ASN} agent trials today; more from it get 429 until tomorrow (UTC). If that is abuse, set AGENT_TRIAL to 0. If it is a real client's network, raise TRIALS_PER_ASN (src/mcp/mcp-trial.ts).</p>`).catch(() => false);
    return json({ error: "Too many trials from this network today. Ask the founder to sign in instead." }, 429, { "Retry-After": "3600" });
  }
  if (!(await reserveDailyCap(db, "agent_trial"))) {
    await alertOwner(env, "agent_trial_cap", "Agent trials: the daily cap is reached", `<p>All ${DAILY_CAPS.agent_trial} agent trials for today are started; more get 429 until tomorrow (UTC). Raise DAILY_CAPS.agent_trial (src/platform/caps.ts), or set AGENT_TRIAL to 0 if it is abuse.</p>`).catch(() => false);
    return json({ error: "No more trials today. Ask the founder to sign in instead." }, 429, { "Retry-After": "3600" });
  }

  const site = linkSite(issuer).brand;
  const trialId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const expiresAt = new Date(now + TRIAL_TTL_MS).toISOString();
  await db
    .prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, brand) VALUES (?, ?, ?, 0, ?, ?, ?)`)
    .bind(userId, "Agent trial", `trial-${trialId}@${TRIAL_EMAIL_DOMAIN}`, nowIso, nowIso, site.id === DEFAULT_BRAND.id ? null : site.id)
    .run();
  let company: { id: string; name: string; slug: string };
  try {
    // No email or name: the company DO has no founder to write to
    company = await createCompanyRecord(env, { id: userId, email: null, name: null }, idea ? "describe" : "surprise", idea || undefined, site.id === DEFAULT_BRAND.id ? undefined : site.id);
  } catch (e) {
    console.error("agent trial: company not made", String((e as Error)?.message || e).slice(0, 200));
    await db.prepare(`DELETE FROM "user" WHERE id = ?`).bind(userId).run().catch(() => {});
    return json({ error: "Something went wrong on our side. Try again in a minute." }, 500);
  }
  const grantId = crypto.randomUUID();
  // The trial row first: whatever fails after it, the cron deletes it all
  await db
    .prepare(`INSERT INTO agent_trial (id, user_id, company_id, grant_id, ref, client, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(trialId, userId, company.id, grantId, ref, client, nowIso, expiresAt)
    .run();
  await db
    .prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at, ref) VALUES (?, ?, ?, 'full', ?, ?, ?, ?)`)
    .bind(grantId, userId, company.id, TRIAL_CLIENT_ID, `Agent trial (${client})`, nowIso, ref)
    .run();
  const token = await issueTrialToken(db, grantId, TRIAL_CLIENT_ID, resourceOf(issuer), now + TRIAL_TTL_MS);
  const claimUrl = await claimUrlOf(env, issuer, trialId);
  // One line per trial (no address): which store and client start them
  console.log(JSON.stringify({ trial: "start", ref, client, asn: Number.isInteger(asn) ? asn : null }));
  const mcpUrl = issuer + "/mcp";
  const name = site.id;
  return json(
    {
      company: { slug: company.slug, name: company.name },
      expiresAt,
      mcp: { url: mcpUrl, headers: { Authorization: `Bearer ${token}` } },
      token,
      claimUrl,
      tellFounder: `Open this to keep your company (sign in with Google, one click): ${claimUrl}. Unclaimed, it is deleted on ${expiresAt.slice(0, 10)}.`,
      setup: {
        claudeCode: `claude mcp add --transport http ${name} ${mcpUrl} --header "Authorization: Bearer ${token}"`,
        codex: `[mcp_servers.${name}]\nurl = "${mcpUrl}"\nhttp_headers = { "Authorization" = "Bearer ${token}" }`,
        json: { mcpServers: { [name]: { type: "http", url: mcpUrl, headers: { Authorization: `Bearer ${token}` } } } },
        claudeAi: "claude.ai and Claude desktop: Settings, Connectors, Add custom connector, this URL, authentication: static header, Authorization: Bearer <token>.",
        curl: `curl -sS ${mcpUrl} -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" -H "Accept: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"whoami","arguments":{}}}'`
      },
      locked: TRIAL_LOCKED,
      next: "Add the server with a setup line (a new session may be needed before its tools load; the curl line calls them meanwhile), call whoami, then follow the start-my-business skill with previews only. Give the founder the claim link now."
    },
    201
  );
}

// ---------- The claim ----------

const claimPage = (title: string, message: string, status: number) => new Response(claimMessagePageHTML(title, message), { status, headers: CONSENT_HEADERS });

/** GET and POST /claim/<token>: the signed-in founder keeps the company. */
export async function handleClaim(request: Request, env: Env, url: URL, auth: Auth): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return claimPage("Not here", "Open the link in your browser.", 405);
  const trialId = await trialIdOfClaim(env, url.pathname.slice(CLAIM_PATH.length));
  if (!trialId) return claimPage("Unknown link", "This claim link doesn't exist. Ask your agent for the link again (claimLink).", 404);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    if (request.method === "POST") return claimPage("Signed out", "Sign in, then open the link again.", 401);
    return (await googleSignInRedirect(auth, request, url.pathname)) || claimPage("Can't sign in", "Sign-in isn't available right now.", 503);
  }
  const db = env.DB;
  const t = await db
    .prepare(`SELECT id, user_id, company_id, grant_id, expires_at, claimed_at, claimed_by, ended_at FROM agent_trial WHERE id = ?`)
    .bind(trialId)
    .first<TrialRow>();
  const why = (row: TrialRow | null) => {
    if (!row) return claimPage("Unknown link", "This trial doesn't exist.", 404);
    if (row.claimed_at) return row.claimed_by === session.user.id ? claimPage("It's yours", "You kept this company already. Connect your agent with sign-in to keep working on it.", 200) : claimPage("Claimed already", "Someone else kept this company.", 410);
    return claimPage("Trial ended", `Unclaimed trials are deleted after ${TRIAL_DAYS} days. Ask your agent to start again.`, 410);
  };
  if (!trialOpen(t)) return why(t);
  const company = await db.prepare(`SELECT id, name, slug FROM "company" WHERE id = ? AND user_id = ?`).bind(t.company_id, t.user_id).first<{ id: string; name: string; slug: string }>();
  if (!company) return claimPage("Trial ended", "This trial's company is gone.", 410);
  if (request.method === "GET") return new Response(claimPageHTML({ companyName: company.name, email: session.user.email, action: url.pathname }, linkSite(url.origin).brand), { headers: CONSENT_HEADERS });

  const done = await claimTrial(env, t, { id: session.user.id, email: session.user.email, name: session.user.name ?? null });
  if (!done) {
    return why(await db.prepare(`SELECT id, user_id, company_id, grant_id, expires_at, claimed_at, claimed_by, ended_at FROM agent_trial WHERE id = ?`).bind(trialId).first<TrialRow>());
  }
  return claimPage(
    `${company.name} is yours`,
    `It is in your account now, with its apps, documents and files. Your agent's trial key stopped: connect it again with sign-in (in Claude Code, add ${url.origin}/mcp without the header, or run /mcp), and everything opens: putting the site live, email, payments.`,
    200
  );
}

/** Move a trial's company to the founder, once: true when this call did
 *  it. The trial token is revoked, the placeholder user goes, the company
 *  DO learns its founder's address. */
export async function claimTrial(env: Env, t: TrialRow, founder: { id: string; email: string; name: string | null }): Promise<boolean> {
  const db = env.DB;
  const now = new Date().toISOString();
  const took = await db
    .prepare(`UPDATE agent_trial SET claimed_at = ?1, claimed_by = ?2 WHERE id = ?3 AND claimed_at IS NULL AND ended_at IS NULL AND expires_at > ?1 RETURNING id`)
    .bind(now, founder.id, t.id)
    .first<{ id: string }>();
  if (!took) return false;
  // Active as a new company of the founder's would be (plan.ts)
  await db
    .prepare(
      `UPDATE "company" SET user_id = ?1, active = ${NEW_COMPANY_ACTIVE_SQL}, activated_at = CASE WHEN ${NEW_COMPANY_ACTIVE_SQL} = 1 THEN ?3 END, last_used_at = ?3
        WHERE id = ?2 AND user_id = ?4`
    )
    .bind(founder.id, t.company_id, now, t.user_id)
    .run();
  await revokeGrant(db, t.grant_id);
  await db.prepare(`DELETE FROM "user" WHERE id = ? AND email LIKE ?`).bind(t.user_id, `%@${TRIAL_EMAIL_DOMAIN}`).run().catch(() => {});
  const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(t.company_id));
  await stub
    .fetch(new Request("https://do/owner", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userEmail: founder.email, userName: founder.name || "" }) }))
    .catch((e) => console.error("agent trial: owner not told", String(e).slice(0, 120)));
  console.log(JSON.stringify({ trial: "claimed" }));
  return true;
}

// ---------- Expiry and numbers ----------

/** The daily cron: trials not claimed in time go, everything of them (the
 *  row stays, ended). Runs whether the switch is on or not. */
export async function expireTrials(env: Env, waitUntil: (p: Promise<unknown>) => void, now = Date.now()): Promise<number> {
  const db = env.DB;
  const { results } = await db
    .prepare(`SELECT id, user_id, company_id, grant_id FROM agent_trial WHERE claimed_at IS NULL AND ended_at IS NULL AND expires_at < ? ORDER BY expires_at LIMIT ${EXPIRE_BATCH}`)
    .bind(new Date(now).toISOString())
    .all<{ id: string; user_id: string; company_id: string; grant_id: string }>();
  let n = 0;
  for (const t of results ?? []) {
    try {
      await revokeGrant(db, t.grant_id);
      const company = await db.prepare(`SELECT id FROM "company" WHERE id = ? AND user_id = ?`).bind(t.company_id, t.user_id).first<{ id: string }>();
      if (company) await deleteCompanyEverything(env, waitUntil, company, t.user_id);
      await db.prepare(`DELETE FROM "user" WHERE id = ? AND email LIKE ?`).bind(t.user_id, `%@${TRIAL_EMAIL_DOMAIN}`).run();
      await db.prepare(`UPDATE agent_trial SET ended_at = ?, end_reason = 'expired' WHERE id = ? AND claimed_at IS NULL`).bind(new Date(now).toISOString(), t.id).run();
      n++;
    } catch (e) {
      // Tried again tomorrow
      console.error("agent trial: not expired", t.id, String((e as Error)?.message || e).slice(0, 200));
    }
  }
  return n;
}

/** /admin/metrics: trials started, claimed and expired a day, and by ref
 *  and client (last 30 days). */
export async function trialMetrics(db: D1Database) {
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const [days, sources] = await Promise.all([
    db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS started, COUNT(claimed_at) AS claimed, SUM(CASE WHEN end_reason = 'expired' THEN 1 ELSE 0 END) AS expired
           FROM agent_trial WHERE created_at >= ? GROUP BY day ORDER BY day DESC`
      )
      .bind(since)
      .all<{ day: string; started: number; claimed: number; expired: number }>(),
    db
      .prepare(`SELECT COALESCE(ref, '(none)') AS ref, COALESCE(client, '?') AS client, COUNT(*) AS started, COUNT(claimed_at) AS claimed FROM agent_trial WHERE created_at >= ? GROUP BY 1, 2 ORDER BY started DESC LIMIT 50`)
      .bind(since)
      .all<{ ref: string; client: string; started: number; claimed: number }>()
  ]);
  return { days: days.results ?? [], sources: sources.results ?? [] };
}
