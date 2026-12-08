// The delete limit's unlock link (Jan, 8 Dec 2026). Every connection,
// free or paid, deletes at most DELETE_LIMITS a day (trash.ts: 3 apps, 1
// repo, 100 documents, 20 files; all to the 7-day trash). When it reaches
// one, the tool's answer has a one-time link (mcp-tools.ts withUnlock): the
// company's owner or an admin opens it in the browser, signed in, sees one
// line and clicks Confirm; that connection may then delete in that company
// for UNLOCK_MS. After that the day's count applies again.
// - The agent can't confirm it: the POST needs the founder's browser
//   session and is same-origin only (worker.ts isCrossSiteWrite), as with
//   the live Stripe confirm links (stripe-approval-link.ts).
// - One use, LINK_TTL_MS; LINKS_PER_DAY per connection; only the token's
//   SHA-256 is stored (delete_unlock, migration 0102).
// - A member, another company's owner, or a revoked connection: refused.
import { recordAudit } from "./audit";
import { googleSignInRedirect, type Auth } from "./auth";
import { reserveDailyLimit } from "./caps";
import { b64url, sha256Hex } from "./encode";
import { companyWithRole } from "./members";
import { liveGrant } from "../mcp/mcp-oauth";
import { CONSENT_HEADERS, deleteMessagePageHTML, walletConfirmPageHTML } from "../mcp/pages/mcp-consent";
import type { Env } from "./types";

export const UNLOCK_LINK_PATH = "/mcp/unlock-deletes/";
export const LINK_TTL_MS = 60 * 60_000;
export const UNLOCK_MS = 30 * 60_000;
/** Unlock links per connection and day (as the confirm links) */
export const UNLOCK_LINKS_PER_DAY = 50;
const TOKEN = /^opdu_[A-Za-z0-9_-]{43}$/;
const hashOf = (token: string) => sha256Hex("delete-unlock:" + token);
const pageOf = (title: string, message: string, status = 200) => new Response(deleteMessagePageHTML(title, message), { status, headers: CONSENT_HEADERS });

/** Whether the connection may delete in the company without the day's
 *  count now (a confirmed link less than UNLOCK_MS ago). False when D1
 *  fails. */
export async function deletesUnlocked(db: D1Database, grantId: string, companyId: string, now = Date.now()): Promise<boolean> {
  try {
    return !!(await db.prepare(`SELECT 1 FROM delete_unlock WHERE grant_id = ? AND company_id = ? AND unlocked_until > ? LIMIT 1`).bind(grantId, companyId, now).first());
  } catch {
    return false;
  }
}

/** A one-time unlock link for the connection and company, or why none was made. */
export async function makeDeleteUnlockLink(db: D1Database, o: { grantId: string; companyId: string; origin: string }, now = Date.now()): Promise<{ url: string; expiresInMinutes: number } | { error: string }> {
  if (!o.grantId || !o.companyId) return { error: "No unlock link from here." };
  if (!(await reserveDailyLimit(db, `delete_unlock_links:${o.grantId}`, UNLOCK_LINKS_PER_DAY))) {
    return { error: `This connection made ${UNLOCK_LINKS_PER_DAY} unlock links today, the most a day (UTC).` };
  }
  const token = "opdu_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
  await db
    .prepare(`INSERT INTO delete_unlock (token_hash, grant_id, company_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(await hashOf(token), o.grantId, o.companyId, new Date(now).toISOString(), now + LINK_TTL_MS)
    .run();
  return { url: o.origin + UNLOCK_LINK_PATH + token, expiresInMinutes: LINK_TTL_MS / 60_000 };
}

/** What a delete limit's refusal carries for the agent: the link for the
 *  founder, or why there is none (the tools, mcp-tools.ts; upload
 *  replaces, mcp-upload.ts). */
export async function unlockAnswer(db: D1Database, o: { grantId: string; companyId: string; origin?: string | null }): Promise<Record<string, unknown>> {
  const link = o.origin
    ? await makeDeleteUnlockLink(db, { grantId: o.grantId, companyId: o.companyId, origin: o.origin }).catch(() => ({ error: "No unlock link could be made now." }))
    : { error: "No unlock link from here." };
  if (!("url" in link)) return { error: link.error };
  return {
    link: link.url,
    expiresInMinutes: link.expiresInMinutes,
    note: `Give the founder this link: signed in as the company's owner or an admin, they confirm it, and this connection may delete for ${UNLOCK_MS / 60_000} minutes more (all to the 7-day trash). You can't open it yourself; call again once they confirmed.`
  };
}

/** The daily cron: rows a day past their link's and their unlock's end go. */
export async function pruneDeleteUnlocks(db: D1Database, now = Date.now()): Promise<void> {
  await db.prepare(`DELETE FROM delete_unlock WHERE expires_at < ?1 AND COALESCE(unlocked_until, 0) < ?1`).bind(now - 86400_000).run();
}

/** GET /mcp/unlock-deletes/<token>: the confirm page for the company's
 *  owner or an admin, signed in. POST decision=confirm|reject: the click
 *  (one use). */
export async function handleDeleteUnlockLink(request: Request, env: Env, url: URL, auth: Auth, now = Date.now()): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return pageOf("Not here", "Open the link in your browser.", 405);
  const token = url.pathname.slice(UNLOCK_LINK_PATH.length);
  if (!TOKEN.test(token)) return pageOf("Unknown link", "This unlock link doesn't exist. Ask your agent for a new one.", 404);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    if (request.method === "POST") return pageOf("Signed out", "Sign in, then open the link again.", 401);
    return (await googleSignInRedirect(auth, request, url.pathname)) || pageOf("Can't sign in", "Sign-in isn't available right now.", 503);
  }
  const userId = session.user.id;
  const hash = await hashOf(token);
  const row = await env.DB.prepare(`SELECT grant_id, company_id, expires_at, used_at FROM delete_unlock WHERE token_hash = ?`)
    .bind(hash)
    .first<{ grant_id: string; company_id: string; expires_at: number; used_at: number | null }>();
  // The company's owner or an admin, now; anyone else sees no link at all
  const company = row ? await companyWithRole<{ id: string; name: string }>(env.DB, row.company_id, userId, "admin", "c.id, c.name") : null;
  if (!row || !company) return pageOf("Unknown link", "This unlock link doesn't exist, or it is for a company you don't own or run.", 404);
  if (row.used_at) return pageOf("Link used", "This unlock link was used already: each works once.", 410);
  if (row.expires_at <= now) return pageOf("Link expired", `Unlock links work ${LINK_TTL_MS / 60_000} minutes. Ask your agent for a new one.`, 410);
  const grant = await liveGrant(env.DB, row.grant_id);
  if (!grant) return pageOf("Connection revoked", "The agent that made this link was disconnected, so the link no longer works.", 410);
  const minutes = UNLOCK_MS / 60_000;
  if (request.method === "GET") {
    const view = {
      title: `Let your agent delete more in ${company.name}?`,
      lines: [`For ${minutes} minutes, this agent connection may delete apps, repos, documents and files in ${company.name} beyond its daily limit. Everything deleted stays in the trash for 7 days.`, `Connection: ${grant.client_name}.`],
      confirm: `Unlock for ${minutes} minutes`
    };
    return new Response(walletConfirmPageHTML(view, url.pathname), { headers: CONSENT_HEADERS });
  }
  const body = await request.text().catch(() => "");
  const decision = body.length <= 2000 ? new URLSearchParams(body).get("decision") : null;
  if (decision !== "confirm" && decision !== "reject") return pageOf("Nothing done", "Click a button on the page.", 400);
  const used = await env.DB.prepare(
    `UPDATE delete_unlock SET used_at = ?1, used_by = ?2, unlocked_until = ?3 WHERE token_hash = ?4 AND used_at IS NULL AND expires_at > ?1 RETURNING grant_id`
  )
    .bind(now, userId, decision === "confirm" ? now + UNLOCK_MS : null, hash)
    .first<{ grant_id: string }>();
  if (!used) return pageOf("Link used", "This unlock link was used already: each works once.", 410);
  await recordAudit(env.DB, {
    companyId: company.id,
    kind: "user",
    actorId: userId,
    label: session.user.email || null,
    via: "link",
    action: `deletes.${decision === "confirm" ? "unlock" : "keep"}`,
    detail: JSON.stringify({ grant: row.grant_id, minutes }),
    ok: true
  });
  if (decision === "reject") return pageOf("Nothing changed", "The daily delete limit stays. Your agent sees nothing changed.");
  return pageOf("Unlocked", `For the next ${minutes} minutes your agent may delete in ${company.name} beyond its daily limit. Deleted things stay in the trash for 7 days.`);
}
