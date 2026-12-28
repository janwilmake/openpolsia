// "My AI account is covered by a DPA with this company" (customer-data.ts),
// asked outside a chat. The sign-in asks it first (the Allow page,
// mcp-oauth.ts); this file is for when the sign-in lies in the past: the
// switch went on after it, the person joined or got the company later, or
// the 180 days end soon. Then it is asked where the person is anyway:
// - on the card with the switch, right after turning it on (account-pages.ts);
// - a line on /dashboard, and on the company's page for a member;
// - right after joining the company by an invite (askAfterJoin);
// - in the last RENEW_DAYS, also one line in whoami's answer (confirmEndsSoon).
// All of them end on /attest/<company> (mcp/attest.ts). A call without the
// tick is still refused, with the link (customer-data.ts attestRefusal).
//
// Not by the MCP's own step-up (403 insufficient_scope), looked at in
// December 2026: Claude does it, ChatGPT needs scopes declared on every tool,
// Cursor shows the error and no way on; and here a new sign-in is a new
// connection, which would lose the person's ticks for their other companies.
//
// A connection that signed in while the switch was on and the person was in
// the company was asked on the Allow page: without a tick they left the
// company out, so the dashboard doesn't ask again (`left`); the company's
// page still offers it.
import { AUTO_CLIENT_ID, EVAL_CLIENT_ID, STATIC_CLIENT_ID } from "../mcp/client-ids";
import { TRIAL_CLIENT_ID } from "../mcp/trial-rules";
import { ATTEST_DAYS, attestValid } from "./attest-check";
import { ATTEST_PATH } from "./customer-data";
import { trustsToConfirm, type AutoConnectEnv } from "./claude-org";
import { accessSql } from "./members";

/** Asked again this many days before a tick runs out */
export const RENEW_DAYS = 14;
/** Only connections used in the last days: old ones of the same app stay out of the list */
const USED_DAYS = 30;
const DAY = 86400_000;

/** When a tick that counts now runs out */
const untilOf = (at: string) => new Date(Date.parse(at) + ATTEST_DAYS * DAY).toISOString();
const endsSoon = (until: string, now: number) => Date.parse(until) - now < RENEW_DAYS * DAY;

export interface ToConfirm {
  id: string;
  name: string;
  slug: string;
  /** The person's own connections. until: a tick that still counts and ends soon; left: they were asked at the sign-in and left it out */
  apps: { grantId: string; client: string; connected: string; until: string | null; left: boolean }[];
  /** Everyone who comes in by the company's Claude organisation: the owner's one tick */
  trusts: { id: string; domain: string; until: string | null }[];
}

/** What this person can confirm now, per company of theirs with the switch
 *  on (companyId: only that one). [] for everyone else, and before migration 0154. */
export async function toConfirm(env: AutoConnectEnv, userId: string, companyId: string | null = null, now = Date.now()): Promise<ToConfirm[]> {
  const db = env.DB;
  const out = new Map<string, ToConfirm>();
  const of = (c: { id: string; name: string; slug: string }) => out.get(c.id) ?? out.set(c.id, { id: c.id, name: c.name, slug: c.slug, apps: [], trusts: [] }).get(c.id)!;
  // (own connections aren't asked for a company that takes only its organisation's AI: refused there anyway)
  const { results } = await db
    .prepare(
      `SELECT c.id, c.name, c.slug, c.customer_data_at AS since, g.id AS grant_id, g.client_id, g.client_name, g.created_at,
              (SELECT MAX(a.at) FROM ai_attestation a WHERE a.grant_id = g.id AND a.company_id = c.id) AS at,
              CASE WHEN c.user_id = ?1 THEN (SELECT MAX(x.at) FROM company_audit x WHERE x.company_id = c.id AND x.action = 'transfer.accept')
                   ELSE (SELECT m.created_at FROM company_member m WHERE m.company_id = c.id AND m.user_id = ?1) END AS joined
         FROM "company" c JOIN mcp_grant g ON g.user_id = ?1 AND g.revoked_at IS NULL AND g.client_id NOT IN ('${AUTO_CLIENT_ID}', '${EVAL_CLIENT_ID}', '${TRIAL_CLIENT_ID}')
        WHERE c.customer_data_at IS NOT NULL AND c.ai_access IS NOT 'managed' AND ${accessSql("?1")} AND (?2 IS NULL OR c.id = ?2)
          AND COALESCE(g.last_used_at, g.created_at) > ?3
        ORDER BY c.name, COALESCE(g.last_used_at, g.created_at) DESC LIMIT 200`
    )
    .bind(userId, companyId, new Date(now - USED_DAYS * DAY).toISOString())
    .all<{ id: string; name: string; slug: string; since: string; grant_id: string; client_id: string; client_name: string; created_at: string; at: string | null; joined: string | null }>();
  for (const r of results ?? []) {
    const until = attestValid(r.at, r.since, now) ? untilOf(r.at!) : null;
    if (until && !endsSoon(until, now)) continue;
    const askedAtSignIn = r.client_id !== STATIC_CLIENT_ID && r.created_at >= r.since && r.created_at >= (r.joined ?? "");
    of(r).apps.push({ grantId: r.grant_id, client: r.client_name, connected: r.created_at, until, left: !r.at && askedAtSignIn });
  }
  for (const t of await trustsToConfirm(env, userId, companyId)) {
    const until = attestValid(t.attested_at, t.since, now) ? untilOf(t.attested_at!) : null;
    if (!until || endsSoon(until, now)) of({ id: t.company_id, name: t.name, slug: t.slug }).trusts.push({ id: t.id, domain: t.domain, until });
  }
  return [...out.values()];
}

/** For a page: never in its way */
export const toConfirmOr = (env: AutoConnectEnv, userId: string, companyId: string | null = null): Promise<ToConfirm[]> =>
  toConfirm(env, userId, companyId).catch((e) => {
    console.error("AI to confirm not read", String(e).slice(0, 120));
    return [];
  });

/** What the dashboard asks: not what was left out at the sign-in */
export const toAsk = (list: ToConfirm[]): ToConfirm[] => list.map((c) => ({ ...c, apps: c.apps.filter((a) => !a.left) })).filter((c) => c.apps.length || c.trusts.length);

/** The page that asks it for one company; next: where to go on after it */
export const confirmPath = (companyId: string, next?: string) => `${ATTEST_PATH}/${encodeURIComponent(companyId)}${next ? `?next=${encodeURIComponent(next)}` : ""}`;

/** Where that page may go on to: the steps after joining, nothing else */
export const nextOf = (v: string | null | undefined): string | null => (v && /^\/(start|pay)(\/[A-Za-z0-9_-]+)*(\?joined=1)?$/.test(v) ? v : null);

/** Just joined: with an AI connected already, first the question for this company, then on to `next` */
export async function askAfterJoin(env: AutoConnectEnv, userId: string, companyId: string, next: string): Promise<string> {
  return nextOf(next) && (await toConfirmOr(env, userId, companyId)).length ? confirmPath(companyId, next) : next;
}

/** The day this connection's tick for the company ends, in its last RENEW_DAYS; else null. Never throws. */
export async function confirmEndsSoon(db: D1Database, grantId: string, companyId: string, now = Date.now()): Promise<string | null> {
  const r = await db
    .prepare(`SELECT c.customer_data_at AS since, (SELECT MAX(a.at) FROM ai_attestation a WHERE a.grant_id = ?1 AND a.company_id = c.id) AS at FROM "company" c WHERE c.id = ?2 AND c.customer_data_at IS NOT NULL`)
    .bind(grantId, companyId)
    .first<{ since: string; at: string | null }>()
    .catch(() => null);
  if (!r || !attestValid(r.at, r.since, now)) return null;
  const until = untilOf(r.at!);
  return endsSoon(until, now) ? until.slice(0, 10) : null;
}
