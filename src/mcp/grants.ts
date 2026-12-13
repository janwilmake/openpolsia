// A connection of a founder's agent (mcp_grant): may it be used now, and
// revoking it. Apart from mcp-oauth.ts: a company's object asks it for the
// founder's routines (routine-triggers.ts).
import { retryRead } from "../platform/db-retry";

/** The one access level and OAuth scope (mcp_grant.preset). Grants with
 *  any other preset (the old "read" and "build") are revoked on use. */
export const MCP_SCOPE = "full";

export interface Grant {
  id: string;
  user_id: string;
  /** The connection's company (requests without a session, while the founder has one), or null.
   *  Not checked here: mcp-account.ts checks the owner on every request. */
  company_id: string | null;
  client_id: string;
  client_name: string;
  /** The store it came from (cleanRef), or null */
  ref: string | null;
  /** Its client's redirect addresses, JSON (mcp_client): where its sign-in
   *  code goes. None for a trial or a connection token */
  redirect_uris?: string | null;
}

/** A grant that may be used now: not revoked, of the one access level (an
 *  old preset is revoked here). null otherwise. */
export async function liveGrant(db: D1Database, grantId: string): Promise<Grant | null> {
  const g = await retryRead(() =>
    db
      .prepare(`SELECT id, user_id, company_id, preset, client_id, client_name, ref, revoked_at, (SELECT redirect_uris FROM mcp_client c WHERE c.client_id = mcp_grant.client_id) AS redirect_uris FROM mcp_grant WHERE id = ?`)
      .bind(grantId)
      .first<{ id: string; user_id: string; company_id: string | null; preset: string; client_id: string; client_name: string; ref: string | null; revoked_at: string | null; redirect_uris: string | null }>(),
    "mcp_grant:" + grantId
  );
  if (!g || g.revoked_at) return null;
  if (g.preset !== MCP_SCOPE) {
    await revokeGrant(db, g.id);
    return null;
  }
  return { id: g.id, user_id: g.user_id, company_id: g.company_id || null, client_id: g.client_id, client_name: g.client_name, ref: g.ref ?? null, redirect_uris: g.redirect_uris ?? null };
}

/** Revoke a grant (optionally only of this user): its tokens stop at once
 *  and its sessions go. True when it was active. */
export async function revokeGrant(db: D1Database, grantId: string, userId?: string): Promise<boolean> {
  const row = await db
    .prepare(`UPDATE mcp_grant SET revoked_at = ? WHERE id = ? ${userId ? "AND user_id = ?" : ""} AND revoked_at IS NULL RETURNING id`)
    .bind(...[new Date().toISOString(), grantId, ...(userId ? [userId] : [])])
    .first<{ id: string }>();
  // (another user's grant: left alone)
  if (userId && !row) return false;
  await db.batch([db.prepare(`DELETE FROM mcp_token WHERE grant_id = ?`).bind(grantId), db.prepare(`DELETE FROM mcp_session WHERE grant_id = ?`).bind(grantId)]);
  // The Claude routine triggers it set (routine-triggers.ts) go with it;
  // apart, so a failure here never blocks the revoke (firing checks the
  // grant too)
  await db
    .prepare(`DELETE FROM routine_trigger WHERE grant_id = ?`)
    .bind(grantId)
    .run()
    .catch((e) => console.error("routine triggers of a revoked grant not deleted", String(e).slice(0, 120)));
  return !!row;
}
