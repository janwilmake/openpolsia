// What the daily email says besides its ideas: how many approvals wait for
// the founder (the number /approvals has, with one button to it), and what
// their routines did since the last email. The routines' own words: the lines
// they wrote in the companies' logs (companyLog, source routine), marked as
// outside text by the email (one line, escaped, no links). A routine that
// logs nothing is not in it: we can't see it ran.
import { pendingCount } from "../confirmations";
import type { Env } from "../types";
import { doFacts } from "./facts";
import { oneLine } from "./email";

const DAY = 86400_000;
/** The first email, or one after a long time: no further back than this */
const BACK_MS = 7 * DAY;
/** Companies, lines of each, and characters of a line */
const COMPANIES = 8;
const LINES = 4;
const LINE = 220;

type NewsCompany = { id: string; name: string; slug: string };
export interface RoutineNews {
  company: { id: string; name: string };
  lines: { text: string; failed: boolean }[];
  /** Entries that didn't fit */
  more: number;
}
export interface News {
  /** Approvals waiting for the founder, all their companies (only the number) */
  waiting: number;
  /** Some of them asked since the last email, or a routine did something */
  fresh: boolean;
  did: RoutineNews[];
}

const cut = (s: string): string => (s.length > LINE ? `${s.slice(0, LINE - 1).replace(/\s+\S*$/, "")}…` : s);

/** email: the founder's, as their routines' log lines have it: not our own
 *  lines, nor those of who had the company before. companies: the ones the email may be about (ideas.ts companiesOf: none with customer data). Never fails: an email goes out without it */
export async function newsOf(env: Env, userId: string, email: string, companies: NewsCompany[], origin: string, now: number): Promise<News> {
  try {
    const last = await env.DB.prepare(`SELECT MAX(at) AS at FROM ideas_email WHERE user_id = ?`).bind(userId).first<string>("at");
    const since = Math.max(now - BACK_MS, Date.parse(last || "") || 0);
    const from = new Date(since).toISOString();
    // (written while this runs: the next email's)
    const upTo = new Date(now).toISOString();
    const [waiting, asked, wrote] = await Promise.all([
      pendingCount(env.DB, userId, now),
      pendingCount(env.DB, userId, now, since),
      // Only the companies whose log was written since are asked for it
      env.DB
        .prepare(`SELECT DISTINCT company_id FROM mcp_call WHERE company_id IN (SELECT value FROM json_each(?1)) AND at > ?2 AND tool = 'companyLog' AND ok = 1`)
        .bind(JSON.stringify(companies.map((c) => c.id)), from)
        .all<{ company_id: string }>()
    ]);
    const ids = new Set((wrote.results ?? []).map((r) => r.company_id));
    const read = await Promise.all(
      companies
        .filter((c) => ids.has(c.id))
        .slice(0, COMPANIES)
        .map(async (c): Promise<RoutineNews> => {
          const log = (await doFacts(env, c, origin))?.log ?? [];
          const mine = log.filter((e) => e.mode === "engine" && e.who.toLowerCase() === email.toLowerCase() && e.updatedAt > from && e.updatedAt <= upTo && (e.result === "done" || e.result === "failed"));
          return {
            company: { id: c.id, name: c.name },
            lines: mine.slice(0, LINES).map((e) => ({ text: cut(oneLine(e.did || e.intention)), failed: e.result === "failed" })),
            more: Math.max(0, mine.length - LINES)
          };
        })
    );
    const did = read.filter((r) => r.lines.length);
    return { waiting, fresh: asked > 0 || did.length > 0, did };
  } catch (e) {
    console.error("ideas news not read", String((e as Error)?.message || e).slice(0, 160));
    return { waiting: 0, fresh: false, did: [] };
  }
}
