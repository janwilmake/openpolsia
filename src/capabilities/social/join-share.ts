// Who joined a company by auto-connect (mcp/auto-connect.ts) saw no page, so
// nobody told them that it can use their own social accounts (personal.ts).
// All of those stay out of it, also ones they connect later (company_member
// socials_wait_at, migration 0221; personal.ts USABLE_SCOPES), until they say
// yes here: one line with a button on the company's page, signed in, never by
// an AI. Their AI tells them once per account, with the page's address.
// Joining by an invite: the invite's page says it.
import { escapeHtml, type Env } from "../../platform/types";
import { recordAudit } from "../../platform/audit";
import { NETWORK_LABEL, type SocialNetwork } from "./social";
import { personalScope } from "./personal";

/** The networks of theirs that wait for their yes in this company. untold:
 *  only the ones their AI didn't tell them about yet (funnel_event
 *  socials_held). Never throws: before migration 0221, none. */
export async function heldSocials(db: D1Database, userId: string, companyId: string, untold = false): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT a.network FROM company_member m JOIN social_account a ON a.company_id = ?3
        WHERE m.company_id = ?2 AND m.user_id = ?1 AND m.socials_wait_at IS NOT NULL${
          untold ? ` AND NOT EXISTS (SELECT 1 FROM funnel_event f WHERE f.user_id = ?1 AND f.kind = 'socials_held' AND f.feature = ?2 AND f.last_at >= MAX(m.created_at, a.connected_at))` : ""
        } ORDER BY a.network`
    )
    .bind(userId, companyId, personalScope(userId))
    .all<{ network: string }>()
    .catch(() => ({ results: [] }));
  return (results ?? []).map((r) => NETWORK_LABEL[r.network as SocialNetwork] ?? r.network);
}

/** What their AI tells them then */
export const heldLine = (company: { name: string; slug: string }, networks: string[], origin: string): string =>
  `Tell the person this now, in one sentence: "${company.name}" can't use the social accounts they connected to their own account (${networks.join(", ")}). If they want it to, they say so themselves, signed in, on ${origin}/dashboard/${encodeURIComponent(company.slug)}.`;

/** The line on the company's page */
export const heldSocialsHTML = (companyId: string, company: string, networks: string[]): string =>
  `<form class="notice" id="my-socials" method="post" action="/api/company/${encodeURIComponent(companyId)}/my-socials">${escapeHtml(company)} can't use the social accounts you connected to your account (${escapeHtml(networks.join(", "))}). If you share them, it can use them and any you connect later in full, and so can the other people in it, until you disconnect them or leave. <button class="cta sm">Share them</button></form>`;

/** Their yes: POST /api/company/<id>/my-socials (worker.ts: same origin only). false: nothing waited */
export async function shareSocials(db: D1Database, companyId: string, user: { id: string; email: string }): Promise<boolean> {
  const networks = await heldSocials(db, user.id, companyId);
  // (the page shows the button only with accounts: nothing to say yes to without)
  if (!networks.length) return false;
  const r = await db.prepare(`UPDATE company_member SET socials_wait_at = NULL WHERE company_id = ? AND user_id = ? AND socials_wait_at IS NOT NULL`).bind(companyId, user.id).run();
  if (!Number(r.meta?.changes)) return false;
  await recordAudit(db, { companyId, kind: "user", actorId: user.id, label: user.email, via: "page", signedIn: "website", action: "socials.share", detail: networks.join(", ") });
  return true;
}
