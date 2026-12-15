// Who put an app version where it is (app_version.by_role, apps.ts): an
// app's secrets, its live Stripe key and its phone key reach only versions
// an admin or the owner deployed (a preview) or put live (production); a
// member's deploy is a preview that runs without them (security fix of 15
// December 2026: members deploy only to preview).
//
// Versions from before the role was recorded (by_role NULL) are judged once
// by the company's own history: the call log (mcp_call, 30 days: members
// came on 7 December, migration 0072) and the activity (company_audit, a
// year, since 8 December). An app that anyone who isn't the owner or an
// admin now ever deployed (its preview) or put live, rolled back or
// deployed with goLive (its live version) keeps its old versions without
// secrets ("member") until an admin or the owner deploys or promotes it
// again; every other old version is "legacy" and keeps them. A row whose
// arguments can't be read counts for every app (fail closed). A failed read
// decides nothing: asked again later, and until then those versions run
// without secrets.

// Behind late() (late-part.ts): only apps.ts readTrust calls it, once per
// company; apps.ts trustedRole says which roles get secrets.

/** Roles a version can carry; "legacy": before roles, judged trusted */
export type VersionRole = "owner" | "admin" | "member" | "legacy";

/** The apps whose old versions aren't trusted, by environment ("*": every app). */
export interface UntrustedApps {
  preview: Set<string>;
  production: Set<string>;
}

const LIVE_TOOLS = ["deployApp", "promoteApp", "rollbackApp"];

/** What one logged call did to which app: null when it did nothing to an
 *  app's versions (a refused one never gets here). */
export function versionCall(tool: string, rawArgs: string | null): { app: string; preview: boolean; production: boolean } | null {
  if (!LIVE_TOOLS.includes(tool)) return null;
  let args: Record<string, unknown> | null = null;
  try {
    const v = rawArgs ? JSON.parse(rawArgs) : null;
    args = v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    args = null;
  }
  const name = args ? (typeof args.app === "string" && args.app ? args.app : typeof args.name === "string" && args.name ? args.name : null) : null;
  const app = name ?? "*";
  if (tool === "deployApp") {
    // goLive unknown (args unreadable): live too
    const live = !args || (args.goLive !== undefined && args.goLive !== false);
    return { app, preview: true, production: live };
  }
  return { app, preview: false, production: true };
}

/** The apps (by environment) that someone who isn't the owner or an admin
 *  now deployed or put live, from the company's call log and activity.
 *  Throws when D1 can't be read (the caller asks again later). */
export async function untrustedApps(db: D1Database, companyId: string): Promise<UntrustedApps> {
  const out: UntrustedApps = { preview: new Set(), production: new Set() };
  // The owner and the admins now; anyone else (a member, someone gone, a
  // deleted account) counts against the versions
  const trusted = `(SELECT user_id FROM "company" WHERE id = ?1 UNION SELECT user_id FROM company_member WHERE company_id = ?1 AND role = 'admin')`;
  const tools = LIVE_TOOLS.map((t) => `'${t}'`).join(", ");
  const calls = await db
    .prepare(
      `SELECT mc.tool AS tool, mc.args AS args FROM mcp_call mc LEFT JOIN mcp_grant g ON g.id = mc.grant_id
        WHERE mc.company_id = ?1 AND mc.ok = 1 AND mc.tool IN (${tools}) AND (g.user_id IS NULL OR g.user_id NOT IN ${trusted})`
    )
    .bind(companyId)
    .all<{ tool: string; args: string | null }>()
    .then((r) => r.results ?? [])
    .catch((e) => {
      // Before migration 0072 (no company_member): nobody but the owner could deploy
      if (/no such table: (main\.)?company_member/i.test(String((e as Error)?.message ?? e))) return [] as { tool: string; args: string | null }[];
      throw e;
    });
  const audit = await db
    .prepare(
      `SELECT action AS tool, detail AS args FROM company_audit
        WHERE company_id = ?1 AND ok = 1 AND action IN (${tools}) AND actor_kind IN ('mcp', 'user') AND (actor_id IS NULL OR actor_id NOT IN ${trusted})`
    )
    .bind(companyId)
    .all<{ tool: string; args: string | null }>()
    .then((r) => r.results ?? [])
    .catch((e) => {
      // Before migration 0085 (no activity) or 0072: the call log alone
      if (/no such table: (main\.)?company_(audit|member)/i.test(String((e as Error)?.message ?? e))) return [] as { tool: string; args: string | null }[];
      throw e;
    });
  for (const r of [...calls, ...audit]) {
    const c = versionCall(r.tool, r.args);
    if (!c) continue;
    if (c.preview) out.preview.add(c.app);
    if (c.production) out.production.add(c.app);
  }
  return out;
}

/** An old version's role: "member" when its app's environment is in the
 *  untrusted set (or every app is), else "legacy". */
export function legacyRole(u: UntrustedApps, app: string, env: string): VersionRole {
  const set = env === "production" ? u.production : u.preview;
  return set.has("*") || set.has(app) ? "member" : "legacy";
}

/** The role of each old version (apps.ts readTrust), in its order. */
export async function judgeOldVersions(db: D1Database, companyId: string, versions: { app: string; env: string }[]): Promise<VersionRole[]> {
  const u = await untrustedApps(db, companyId);
  return versions.map((v) => legacyRole(u, v.app, v.env));
}
