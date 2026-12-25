// Daily ideas on /admin/metrics: founders by the week they first connected
// an AI, and by that AI, from connecting to something live. Counts only.
import { appOf } from "../../mcp/mcp-clients";
import { notEvalUser } from "../evals";
import { AFTER_PAUSE_MS, ON_MS } from "./state";

const DAY = 86400_000;
export const FUNNEL_WEEKS = 12;
/** Each step: its head and what it counts, of these founders */
export const IDEAS_STEPS = [
  ["connected", "Connected", "Connected their first AI"],
  ["company", "Company", "Own a company"],
  ["offered", "Offered", "Our answer told their AI to offer it"],
  ["ran", "First run", "The routine ran by itself at least once: an email or a skip"],
  ["on7", "On after 7 days", "It ran on the 7th or 8th day after its first"],
  ["emailed", "Emailed", "Got at least one email"],
  ["clicked", "Clicked", "Opened at least one idea"],
  ["started", "Started", "The conversation started (startIdea)"],
  ["live", "Live in 24 h", "Something went live on that company within 24 hours after the start"]
] as const;
type Step = (typeof IDEAS_STEPS)[number][0];
export type IdeasFunnelRow = { name: string } & Record<Step, number>;
export interface IdeasFunnel {
  onToday: number;
  weeks: IdeasFunnelRow[];
  byAi: IdeasFunnelRow[];
}

export async function ideasFunnel(db: D1Database, now = Date.now()): Promise<IdeasFunnel> {
  const iso = (ms: number) => new Date(ms).toISOString();
  const [rows, on] = await Promise.all([
    db
      .prepare(
        `WITH f AS (
           SELECT user_id, MIN(created_at) AS at, client_id, client_name FROM mcp_grant
            WHERE client_id NOT IN ('agent-trial', 'connection-token') AND ${notEvalUser("user_id")} GROUP BY user_id
         ), r AS (SELECT user_id, MIN(day) AS first FROM ideas_run WHERE asked = 0 GROUP BY user_id)
         SELECT date(f.at, 'weekday 0', '-6 days') AS week, f.client_id, f.client_name, c.redirect_uris,
                EXISTS (SELECT 1 FROM "company" x WHERE x.user_id = f.user_id) AS company,
                EXISTS (SELECT 1 FROM ideas_state x WHERE x.user_id = f.user_id AND x.first_offered_at IS NOT NULL) AS offered,
                r.first IS NOT NULL AS ran,
                EXISTS (SELECT 1 FROM ideas_run x WHERE x.user_id = f.user_id AND x.asked = 0 AND x.day BETWEEN date(r.first, '+7 days') AND date(r.first, '+8 days')) AS on7,
                EXISTS (SELECT 1 FROM ideas_email x WHERE x.user_id = f.user_id AND x.news = 0) AS emailed,
                EXISTS (SELECT 1 FROM idea x WHERE x.user_id = f.user_id AND x.clicked_at IS NOT NULL) AS clicked,
                EXISTS (SELECT 1 FROM idea x WHERE x.user_id = f.user_id AND x.started_at IS NOT NULL) AS started,
                EXISTS (SELECT 1 FROM idea x WHERE x.user_id = f.user_id AND x.went_live = 1) AS live
           FROM f LEFT JOIN r ON r.user_id = f.user_id LEFT JOIN mcp_client c ON c.client_id = f.client_id
          WHERE f.at >= ?`
      )
      .bind(iso(now - FUNNEL_WEEKS * 7 * DAY))
      .all<Record<Step, number> & { week: string; client_id: string; client_name: string | null; redirect_uris: string | null }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM (SELECT user_id FROM ideas_run WHERE asked = 0 AND ${notEvalUser("user_id")} GROUP BY user_id HAVING COUNT(*) > 1 AND (MAX(at) > ?1 OR user_id IN (SELECT user_id FROM ideas_state WHERE skip_until > ?2))) r
          WHERE NOT EXISTS (SELECT 1 FROM ideas_state s WHERE s.user_id = r.user_id AND s.stopped_at IS NOT NULL)`
      )
      .bind(iso(now - ON_MS), iso(now - AFTER_PAUSE_MS))
      .first<{ n: number }>()
  ]);
  const weeks = new Map<string, IdeasFunnelRow>();
  const byAi = new Map<string, IdeasFunnelRow>();
  const add = (map: Map<string, IdeasFunnelRow>, name: string, r: Record<Step, number>) => {
    const row = map.get(name) ?? map.set(name, { name, ...(Object.fromEntries(IDEAS_STEPS.map(([k]) => [k, 0])) as Record<Step, number>) }).get(name)!;
    for (const [k] of IDEAS_STEPS) row[k] += k === "connected" || r[k] ? 1 : 0;
  };
  for (const r of rows.results ?? []) {
    add(weeks, r.week, r);
    // Only an app a connection is proven to be: never a name it chose itself
    add(byAi, appOf(r)?.name ?? "Other", r);
  }
  return {
    onToday: Number(on?.n) || 0,
    weeks: [...weeks.values()].sort((a, b) => b.name.localeCompare(a.name)),
    byAi: [...byAi.values()].sort((a, b) => b.connected - a.connected || a.name.localeCompare(b.name))
  };
}
