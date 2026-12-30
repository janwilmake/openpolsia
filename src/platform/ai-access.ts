// The company switch "Only our organisation's AI" (migration 0187,
// company.ai_access): for a company that wants to choose which AI its people
// use with its data. With it on, an AI reaches the company over MCP only
// through a connection that came in by the company's own route: today a
// colleague's by its trusted Claude organisation (auto-connect, claude-org.ts).
// Every other connection (a person's own sign-in, an eval's, a build's, an
// API token) is refused for it (MANAGED_REFUSAL), and gets nothing of it:
// - the check is attestationMissing (attest-check.ts), the one every call on
//   a company already asks (mcp.ts for company tools, members and the account
//   tools that name a company; domains, daily ideas), one
//   query per call, so a change counts at once;
// - the links a connection left (upload links and drop zones, secret links,
//   file links) ask it too: claude-org.ts usableGrant
//   with the company; a confirmInChat code (confirm-in-chat.ts); a social
//   link (social-link.ts) leaves such a company out. What a
//   signed-in person decides in the browser (/approvals) stays as it was;
// - no answer names it (closedFor): listCompanies and every other list of
//   companies leaves it out, a chat never starts on it or falls back to it,
//   and what is about it too (the wallet, the daily ideas, deleteCompany, an
//   account's deletion) goes without its name. A call that names it hears
//   the refusal, only when its person is in the company: anyone else gets
//   the same "not found" as before. A deleted one stays in the owner's trash
//   list without its name: that list is the only way back;
// - its own skills (company-skills.ts) aren't in skills/list, skills/get or
//   resources (mcp.ts ownSkills);
// - turning it on revokes the repos' clone and push links and rotates the
//   preview addresses (team-shrank.ts);
// - not while the company sells through its owner's own Stripe account
//   (stripe-sharing.ts: the owner's other companies read that account), and
//   while it is on, the company can't start to (stripe-owner.ts MAY_SHARE).
// The dashboard and apps with sign-in are not affected: people signed in to
// us, not an AI connection.
// Only the owner turns it on, with a passkey check made for it alone
// (confirmations.ts kind team, /approvals), and only while a trust lets
// people in (liveTrusts): else it would lock everyone out. The owner or an
// admin turns it off, at once. A trust turned off or suspended later leaves
// it on (no silent opening): the company's page says so. Each change is in
// the company's activity and its team notes.
import { MANAGED_SQL, attestValid, attestationMissing } from "./attest-check";
import { retryRead } from "./db-retry";
import { recordAudit, type SignIn } from "./audit";
import { liveTrusts } from "./claude-org";
import { addConfirmation, type ConfirmationRow } from "./confirmations";
import { accessSql, companyWithRole } from "./members";
import { teamLinksOff } from "./team-shrank";
import type { Env } from "./types";
import { AI_ACCESS_LABEL, SHARING_FIRST } from "./ai-access-text";
import { isSharing } from "../capabilities/payments/stripe-sharing";
import { companyDo } from "./company-region";

export { AI_ACCESS_LABEL, CLOSED_NAME, MANAGED_REFUSAL } from "./ai-access-text";

/** The audit action (detail "on" or "off") */
export const AI_ACCESS_ACTION = "company.aiAccess";
/** The confirmation's key (confirmations.ts aiAccessAsk) */
export const AI_ACCESS_KEY = "aiAccess:managed";

const isMissing = (e: unknown) => /no such (column|table)/i.test(String((e as Error)?.message ?? e));

/** Is it on (false before migration 0187) */
export async function aiManaged(db: D1Database, companyId: string): Promise<boolean> {
  try {
    return (await db.prepare(`SELECT ai_access FROM "company" WHERE id = ?`).bind(companyId).first<{ ai_access: string | null }>())?.ai_access === "managed";
  } catch (e) {
    if (isMissing(e)) return false;
    throw e;
  }
}

/** Is this company closed to this connection now (a read that fails counts
 *  as closed): for what names companies by id (socialLink) */
export async function closedTo(db: D1Database, grantId: string, companyId: string): Promise<boolean> {
  const no = await attestationMissing(db, grantId, companyId);
  return !!no && !("since" in no);
}

/** The companies of this connection's person that refuse it, by id and by
 *  slug: every list of companies leaves them out. One query (with
 *  retryRead: it is on every MCP call); one that still fails throws (never a list with them in it). */
export async function closedFor(db: D1Database, grant: { id: string; user_id: string }): Promise<{ ids: Set<string>; slugs: Set<string> }> {
  const out = { ids: new Set<string>(), slugs: new Set<string>() };
  try {
    const { results } = await retryRead(() => db.prepare(`SELECT c.id, c.slug FROM "company" c WHERE ${MANAGED_SQL} AND ${accessSql("?2")}`).bind(grant.id, grant.user_id).all<{ id: string; slug: string | null }>(), `closed:${grant.id}`);
    for (const r of results ?? []) {
      out.ids.add(r.id);
      if (r.slug) out.slugs.add(r.slug);
    }
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
  return out;
}

/** The companies of this connection's person with the customer-data switch on
 *  that it has no tick for (left out at the sign-in, or not confirmed yet;
 *  not those of closedFor): a chat doesn't start on one while another is
 *  open, and lists that show more than names give only its name. One query;
 *  one that still fails throws, as closedFor. */
export async function unconfirmedFor(db: D1Database, grant: { id: string; user_id: string }, now = Date.now()): Promise<{ ids: Set<string>; slugs: Set<string> }> {
  const out = { ids: new Set<string>(), slugs: new Set<string>() };
  try {
    const { results } = await retryRead(
      () =>
        db
          .prepare(`SELECT c.id, c.slug, c.customer_data_at AS since, (SELECT MAX(a.at) FROM ai_attestation a WHERE a.grant_id = ?1 AND a.company_id = c.id) AS at FROM "company" c WHERE c.customer_data_at IS NOT NULL AND ${accessSql("?2")}`)
          .bind(grant.id, grant.user_id)
          .all<{ id: string; slug: string | null; since: string; at: string | null }>(),
      `unconfirmed:${grant.id}`
    );
    for (const r of results ?? []) {
      if (attestValid(r.at, r.since, now)) continue;
      out.ids.add(r.id);
      if (r.slug) out.slugs.add(r.slug);
    }
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
  return out;
}

/** Turn it on (the owner, after their passkey: approvals.ts; the caller
 *  checked the owner) or off (the owner or an admin: the caller checked).
 *  On only with a live trust. In the company's activity and team notes. */
export async function setAiAccess(env: Env, companyId: string, on: boolean, by: { id: string; email: string | null; via: string; signedIn: SignIn }): Promise<{ ok: boolean; text: string }> {
  if (on && !(await liveTrusts(env, companyId))) return { ok: false, text: "Nothing was done: no Claude organisation lets your team in now, so no AI would reach this company. Turn auto-connect on first." };
  if (on && (await isSharing(env.DB, companyId))) return { ok: false, text: `Nothing was done. ${SHARING_FIRST}` };
  let changed: unknown;
  try {
    changed = await env.DB.prepare(`UPDATE "company" SET ai_access = ? WHERE id = ? AND ai_access IS ${on ? "NOT 'managed'" : "'managed'"} RETURNING id`).bind(on ? "managed" : null, companyId).first();
  } catch (e) {
    if (isMissing(e)) return { ok: false, text: "Nothing was done: this setting isn't available yet. Try again later." };
    throw e;
  }
  let text = on ? "Only your organisation's AI reaches this company now: every other AI connection is refused." : "Any AI your team connects reaches this company again.";
  if (!changed) return { ok: true, text };
  // The repos' clone and push links and the preview addresses an AI had
  // stop too (they aren't per person: anyone in the team makes new ones, by
  // the allowed route)
  if (on && !(await teamLinksOff(env, companyId, true))) text += " The repos' clone and push links made before couldn't be revoked right now: revoke them on each repo's page.";
  await recordAudit(env.DB, { companyId, kind: "user", actorId: by.id, label: by.email, via: by.via, signedIn: by.signedIn, action: AI_ACCESS_ACTION, detail: on ? "on" : "off" });
  const stub = companyDo(env, companyId) as unknown as { teamNote(text: string): Promise<void> };
  await stub
    .teamNote(`${by.email || "Someone"} turned ${on ? "on" : "off"} "${AI_ACCESS_LABEL}"${on ? ": only connections through the company's Claude organisation reach it now." : "."}`)
    .catch((e: unknown) => console.log("ai access: team note failed", String(e).slice(0, 120)));
  return { ok: true, text };
}

/** The owner's ask on the company's page (auto-connect-page.ts): it waits on
 *  /approvals for their passkey. The caller checked that they own it. */
export async function askAiAccess(env: Env, o: { userId: string; companyId: string; companyName: string }): Promise<{ id: string } | { error: string }> {
  if (!(await liveTrusts(env, o.companyId))) return { error: "Turn auto-connect on first: with this on, only people who come in through your Claude organisation reach this company with their AI." };
  if (await isSharing(env.DB, o.companyId)) return { error: SHARING_FIRST };
  return addConfirmation(env.DB, {
    userId: o.userId,
    companyId: o.companyId,
    kind: "team",
    key: AI_ACCESS_KEY,
    title: `Only your organisation's AI for ${o.companyName}`,
    askedBy: null,
    grantId: null,
    payload: { action: "aiAccess" }
  });
}

/** The owner confirmed it on /approvals (their session, the passkey check
 *  for it alone): on, if they still own the company and a trust lets people in */
export async function confirmedAiAccess(env: Env, row: Pick<ConfirmationRow, "user_id" | "company_id">, by: { email: string | null }): Promise<{ ok: boolean; text: string }> {
  const c = await companyWithRole<{ id: string }>(env.DB, row.company_id, row.user_id, "owner", "c.id");
  if (!c) return { ok: false, text: "This company isn't yours any more. Nothing was done." };
  return setAiAccess(env, c.id, true, { id: row.user_id, email: by.email, via: "page", signedIn: "website" });
}
