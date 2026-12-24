// The sign-ups OpenPolsia saved for sites served from files (a static app,
// or the website while it ran without the plan), from 6 to 24 December
// 2026. Since 24 December (Raptor review; Jan: no static sign-up in the 30
// days before) a site served from files takes no form at all: a POST is
// answered "This form can't be sent" (app-serve.ts), and a sign-up form is
// the app's own code (the signup-form recipe,
// skills/start-my-business/signup-form.md). The rows saved before stay in
// the company DO (static_signup): queryAppDb and whoami read them, the
// founder deletes them with deleteSignups, an app's purge and a move take
// them along. Also here: visitorNet, the per-visitor key of the limits
// elsewhere (app-auth.ts, app-open-gate.ts).

import type { AppEnv } from "./app-serve";

/** Rows queryAppDb returns for a site served from files */
export const STATIC_SIGNUP_READ = 200;

/** The table, for a move into a new company DO (app-move-steps.ts) */
export const STATIC_SIGNUP_SQL = [
  `CREATE TABLE IF NOT EXISTS static_signup (id INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT NOT NULL, env TEXT NOT NULL, email TEXT NOT NULL,
     name TEXT, message TEXT, fields TEXT NOT NULL DEFAULT '{}', page TEXT, ref TEXT, created_at TEXT NOT NULL, UNIQUE (app, env, email))`
];

interface Sql {
  exec(query: string, ...bindings: unknown[]): Iterable<any> & { toArray?(): any[] };
}
const rows = (sql: Sql, q: string, ...b: unknown[]) => [...sql.exec(q, ...b)] as any[];

/** The sign-ups of an app environment, newest first (queryAppDb, whoami). */
export function readStaticSignups(sql: Sql, app: string, env: AppEnv, limit: number = STATIC_SIGNUP_READ): { total: number; rows: Record<string, unknown>[] } {
  try {
    const total = Number(rows(sql, "SELECT COUNT(*) AS n FROM static_signup WHERE app = ? AND env = ?", app, env)[0]?.n) || 0;
    const list = rows(sql, "SELECT email, name, message, fields, page, ref, created_at FROM static_signup WHERE app = ? AND env = ? ORDER BY id DESC LIMIT ?", app, env, limit);
    return { total, rows: list.map((r) => ({ ...r })) };
  } catch {
    return { total: 0, rows: [] }; // no table yet
  }
}

/** An app's sign-ups go with it (its purge from the trash). */
export function deleteStaticSignups(sql: Sql, app: string): void {
  try {
    sql.exec("DELETE FROM static_signup WHERE app = ?", app);
  } catch {}
}

/** deleteSignups: the founder's sign-ups of one app environment by address
 *  (at most 100) or from before a time; the number deleted. */
export function deleteSomeStaticSignups(sql: Sql, app: string, env: AppEnv, by: { emails?: string[]; before?: string }): number {
  try {
    let n = 0;
    for (const e of (by.emails || []).slice(0, 100)) n += rows(sql, "DELETE FROM static_signup WHERE app = ? AND env = ? AND email = ? RETURNING id", app, env, String(e).trim().toLowerCase()).length;
    if (by.before) n += rows(sql, "DELETE FROM static_signup WHERE app = ? AND env = ? AND created_at < ? RETURNING id", app, env, by.before).length;
    return n;
  } catch {
    return 0; // no table yet
  }
}

/** The visitor's address for the per-visitor limit: an IPv6 address by its
 *  /64 (one connection gets a whole /64), an IPv4 address as it is. */
export function visitorNet(ip: string): string {
  const a = String(ip || "").trim().toLowerCase();
  if (!a.includes(":")) return a;
  const [head, tail = ""] = a.split("::");
  const h = head ? head.split(":") : [];
  const t = a.includes("::") ? (tail ? tail.split(":") : []) : [];
  const groups = a.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}
