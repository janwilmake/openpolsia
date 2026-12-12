// Where founders are, for the owner (/admin/metrics "Founders by country",
// GET /admin/api/countries) and to put a new company's Durable Object near
// its founder (company-place.ts). Coarse on purpose: the two-letter country
// Cloudflare puts on the request (request.cf.country), no IP address, no
// city.
//
// - Stored once on "user".country (migration 0068), first seen: at sign-up
//   and each sign-in (Google, auth.ts) and when the founder allows an MCP
//   connection (the consent form, mcp-oauth.ts). Those are the founder's
//   own browser; the token exchange and /mcp calls aren't (claude.ai calls
//   from its servers), so they never set it.
// - Users from before have none until they sign in or connect again; no
//   other table holds a founder's country (analytics' countries are site
//   visitors', not founders').
// - The report: sign-ups (last 30 days, all time), weekly active founders
//   (retention.ts, the same rules as WAF) and paid companies per country.
//   Not the owner (ADMIN_EMAILS), eval users nor agent-trial placeholders.
import { notEvalUser } from "./evals";
import { adminEmails } from "./types";
import { paidCompanyRows, weeklyActiveFounderIds } from "./retention";

/** The request's country as Cloudflare saw it: two capital letters, or null
 *  (no request, outside Cloudflare, "XX" unknown, "T1" Tor). */
export function countryOf(request: Request | null | undefined): string | null {
  const c = String((request as { cf?: { country?: unknown } } | null | undefined)?.cf?.country ?? "").toUpperCase();
  return /^[A-Z]{2}$/.test(c) && c !== "XX" ? c : null;
}

/** The user's country, when they have none yet (first seen wins). Never
 *  throws: a sign-up or connection must not fail for this. */
export async function recordCountry(db: D1Database, userId: string | null | undefined, request: Request | null | undefined): Promise<void> {
  const country = countryOf(request);
  if (!country || !userId) return;
  try {
    await db.prepare(`UPDATE "user" SET country = ? WHERE id = ? AND country IS NULL`).bind(country, userId).run();
  } catch (e) {
    console.log("user country not stored", String(e).slice(0, 120));
  }
}

export interface CountryCounts {
  /** Sign-ups in the last `days` days */
  signups: number;
  signupsAll: number;
  /** Weekly active founders now (a doing call in the last 7 days) */
  waf: number;
  /** Companies on a paid plan, out of its trial / on trial */
  paid: number;
  onTrial: number;
}

export interface CountryReport {
  days: number;
  /** Per country, most active first; unknown (no country stored) apart */
  byCountry: ({ country: string } & CountryCounts)[];
  unknown: CountryCounts;
  total: CountryCounts;
}

const zero = (): CountryCounts => ({ signups: 0, signupsAll: 0, waf: 0, paid: 0, onTrial: 0 });

/** Founders by country: sign-ups, WAF and paid companies. */
export async function countryReport(env: { DB: D1Database; ADMIN_EMAILS?: string }, opts: { now?: number; days?: number } = {}): Promise<CountryReport> {
  const db = env.DB;
  const now = opts.now ?? Date.now();
  const days = opts.days ?? 30;
  const owner = adminEmails(env);
  const since = new Date(now - days * 86400_000).toISOString();
  const users = await db
    .prepare(`SELECT id, email, country, createdAt >= ? AS recent FROM "user" WHERE ${notEvalUser("id")}`)
    .bind(since)
    .all<{ id: string; email: string | null; country: string | null; recent: number }>();
  const countryOfUser = new Map<string, string>();
  const per = new Map<string, CountryCounts>();
  const unknown = zero();
  const total = zero();
  const row = (c: string | null | undefined) => {
    if (!c) return unknown;
    let r = per.get(c);
    if (!r) per.set(c, (r = zero()));
    return r;
  };
  for (const u of users.results ?? []) {
    if (u.email && owner.includes(u.email.toLowerCase())) continue;
    if (u.country) countryOfUser.set(u.id, u.country);
    for (const r of [row(u.country), total]) {
      r.signupsAll++;
      if (Number(u.recent)) r.signups++;
    }
  }
  for (const id of await weeklyActiveFounderIds(env, now)) {
    for (const r of [row(countryOfUser.get(id)), total]) r.waf++;
  }
  for (const p of await paidCompanyRows(db, owner, now)) {
    for (const r of [row(countryOfUser.get(p.userId)), total]) p.onTrial ? r.onTrial++ : r.paid++;
  }
  const byCountry = [...per]
    .map(([country, c]) => ({ country, ...c }))
    .sort((a, b) => b.waf - a.waf || b.paid - a.paid || b.signups - a.signups || b.signupsAll - a.signupsAll || a.country.localeCompare(b.country));
  return { days, byCountry, unknown, total };
}
