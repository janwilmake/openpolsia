// Who used their connected AI in the last 7 days (/admin/metrics): name,
// address, websites, tool calls in the last 24 hours and in all, the last
// one, and whether they changed something (a doing call: retention.ts, so
// the ones that did are the WAF). The addresses are shown, with a link to
// Fastmail's search for them: the owner's page only, never the JSON of
// /admin/api/retention (masked) nor the daily mail.
//
// All their calls: the call log (mcp_call, 30 days) and, for the days before
// it, the rollup (founder_activity_day).
import { activeOwnDomains, websiteAddress } from "../capabilities/hosting/app-address";
import { brandOf } from "./brand";
import { notEvalUser } from "./evals";
import { LIVE_DAYS, doingSql } from "./retention";
import { clientOf } from "../mcp/mcp-chatgpt";
import { ourEmails } from "./our-emails";
import type { Env } from "./types";

const DAY = 86400_000;
/** At most this many people (the latest call first) */
export const PEOPLE_MAX = 50;

export interface RecentFounder {
  userId: string;
  name: string;
  email: string;
  /** Their companies' websites, the live ones first */
  sites: { name: string; url: string; live: boolean }[];
  calls24h: number;
  callsAll: number;
  lastAt: string;
  lastTool: string;
  client: string;
  /** A call that changed something went through in the 7 days */
  changed: boolean;
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Everyone with a tool call in the last 7 days (today included, as WAF),
 *  the latest first. Not us, evals or trials. */
export async function recentFounders(env: Pick<Env, "DB" | "ADMIN_EMAILS">, now = Date.now()): Promise<RecentFounder[]> {
  const db = env.DB;
  const ours = await ourEmails(env);
  const from7 = dayOf(now - 6 * DAY);
  const liveFrom = dayOf(now - (LIVE_DAYS - 1) * DAY);
  // (MAX is the only aggregate of its kind, so tool and client are of the latest call)
  const { results } = await db
    .prepare(
      `SELECT g.user_id, u.name, u.email, COUNT(*) AS calls, SUM(m.at >= ?2) AS d1, SUM(m.at >= ?3 AND ${doingSql("m")}) AS doing, MAX(m.at) AS last_at, m.tool, m.client_name, g.client_id
         FROM mcp_call m JOIN mcp_grant g ON g.id = m.grant_id JOIN "user" u ON u.id = g.user_id
        WHERE m.at >= ?1 AND ${notEvalUser("g.user_id")}
        GROUP BY g.user_id HAVING MAX(m.at) >= ?3 ORDER BY last_at DESC`
    )
    .bind(liveFrom, new Date(now - DAY).toISOString(), from7)
    .all<{ user_id: string; name: string | null; email: string | null; calls: number; d1: number; doing: number; last_at: string; tool: string; client_name: string | null; client_id: string }>();
  const people = (results ?? []).filter((p) => !ours.includes((p.email || "").toLowerCase())).slice(0, PEOPLE_MAX);
  if (!people.length) return [];
  const ids = people.map((p) => p.user_id);
  const marks = ids.map((_, i) => `?${i + 1}`).join(", ");
  // Days the call log no longer holds whole
  const older = await db
    .prepare(`SELECT user_id, SUM(doing_calls + read_calls) AS n FROM founder_activity_day WHERE day < ?${ids.length + 1} AND user_id IN (${marks}) GROUP BY user_id`)
    .bind(...ids, liveFrom)
    .all<{ user_id: string; n: number }>()
    .catch(() => ({ results: [] }));
  const before = new Map((older.results ?? []).map((r) => [r.user_id, Number(r.n) || 0]));
  // Their own companies, and those they worked on
  const companies = await db
    .prepare(
      `SELECT x.user_id, c.id, c.name, c.slug, c.brand, EXISTS (SELECT 1 FROM company_app a WHERE a.company_id = c.id AND a.name = 'site' AND a.live IN (1, 2)) AS live
         FROM (SELECT user_id, id AS company_id FROM "company" WHERE user_id IN (${marks})
               UNION SELECT g.user_id, m.company_id FROM mcp_call m JOIN mcp_grant g ON g.id = m.grant_id WHERE g.user_id IN (${marks}) AND m.company_id <> '') x
         JOIN "company" c ON c.id = x.company_id ORDER BY live DESC, c.name`
    )
    .bind(...ids)
    .all<{ user_id: string; id: string; name: string; slug: string | null; brand: string | null; live: number }>();
  const rows = companies.results ?? [];
  const address = new Map<string, string>();
  await Promise.all(
    [...new Map(rows.map((c) => [c.id, c])).values()].map(async (c) => {
      if (c.slug) address.set(c.id, websiteAddress(c.slug, c.live ? await activeOwnDomains(db, c.id) : null, brandOf(c.brand).appsDomain));
    })
  );
  return people.map((p) => ({
    userId: p.user_id,
    name: p.name || "",
    email: p.email || "",
    sites: rows.filter((c) => c.user_id === p.user_id).map((c) => ({ name: c.name, url: address.get(c.id) ?? "", live: !!c.live })),
    calls24h: Number(p.d1) || 0,
    callsAll: Number(p.calls) + (before.get(p.user_id) ?? 0),
    lastAt: p.last_at,
    lastTool: p.tool,
    client: clientOf({ client_id: p.client_id, client_name: p.client_name }),
    changed: Number(p.doing) > 0
  }));
}

/** Fastmail's search for every mail from or to an address. */
export const mailSearchUrl = (email: string) => `https://app.fastmail.com/mail/search:${encodeURIComponent(`with:${email}`)}/`;
