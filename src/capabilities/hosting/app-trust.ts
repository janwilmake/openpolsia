// Who put an app version where it is (app_version.by_role, apps.ts): an
// app's secrets, its live Stripe key and its phone key reach only versions
// an admin or the owner deployed (a preview) or put live (production); a
// member's deploy is a preview that runs without them (security fix of 15
// December 2026: members deploy only to preview).
//
// Versions from before the role was recorded (by_role NULL) are judged once,
// each on its own, by the company's history: the call log (mcp_call, 30
// days, with each call's duration: members came on 7 December, migration
// 0072) and the activity (company_audit, a year, since 8 December). A
// version is "member" only when a successful call that makes such a version
// (deployApp for a preview; promoteApp or deployApp with goLive for a live
// one) by someone who wasn't trusted then, for that app, ran when the
// version was made (MATCH_MS around it). Every other old version is
// "legacy" and keeps its secrets: a member's promote of v1 doesn't touch
// the owner's v5 later. A matched call whose arguments can't be read
// counts for whichever app's version it matches (fail closed, but only at
// that moment). Trusted then: the owner or an admin now, a former owner
// for what they did before their handover (an owner invite they made that
// was accepted, a transfer they accepted away: a concierge build Jan put
// live as the owner stays trusted after he leaves), and someone who joined
// as an admin and isn't a member now. A failed read decides nothing: asked
// again later, and until then those versions run without secrets.
//
// Behind late() (late-part.ts): apps.ts readTrust calls it once per
// company; the admin's dry run (admin.ts) without writing anything.
import { recordAudit } from "../../platform/audit";

/** Roles a version can carry; "legacy": before roles, judged trusted */
export type VersionRole = "owner" | "admin" | "member" | "legacy";

/** A version made by a call that ran from `at` for `ms`: made within this
 *  much before its start or after its end */
export const MATCH_MS = 3_000;
/** A row of the activity has no duration (a call's start, or a page's
 *  record after it is done): this much after or before its time */
export const AUDIT_MATCH_MS = 60_000;

const VERSION_TOOLS = ["deployApp", "promoteApp"];

/** What one logged call made: null when it made no version (a rollback
 *  puts an existing one back; a refused call never gets here). app "*":
 *  its arguments can't be read. */
export function versionCall(tool: string, rawArgs: string | null): { app: string; preview: boolean; production: boolean } | null {
  if (!VERSION_TOOLS.includes(tool)) return null;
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
  // promoteApp with back: true is a rollback (the Firmkit surface logs it as rollbackApp)
  if (args && args.back === true) return null;
  return { app, preview: false, production: true };
}

/** One call that made versions, by someone who wasn't trusted when it ran:
 *  a version made between from and to is theirs */
export interface UntrustedCall {
  app: string;
  preview: boolean;
  production: boolean;
  from: number;
  to: number;
}

interface People {
  trustedNow: Set<string>;
  membersNow: Set<string>;
  /** Former owners: until when they owned it (ms) */
  ownedUntil: Map<string, number>;
  /** Joined as an admin (an accepted admin invite) */
  joinedAdmin: Set<string>;
}

const missing = (e: unknown, tables: string) => new RegExp(`no such table: (main\\.)?(${tables})`, "i").test(String((e as Error)?.message ?? e));
const rows = async <T>(q: Promise<{ results?: T[] }>, tables: string): Promise<T[]> =>
  q.then((r) => r.results ?? []).catch((e) => {
    if (missing(e, tables)) return [] as T[];
    throw e;
  });

/** Who could be trusted, and since or until when (see the top). */
async function people(db: D1Database, companyId: string): Promise<People> {
  const p: People = { trustedNow: new Set(), membersNow: new Set(), ownedUntil: new Map(), joinedAdmin: new Set() };
  const owner = await db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string }>();
  if (owner?.user_id) p.trustedNow.add(owner.user_id);
  for (const m of await rows(db.prepare(`SELECT user_id, role FROM company_member WHERE company_id = ?`).bind(companyId).all<{ user_id: string; role: string }>(), "company_member")) {
    if (m.role === "admin") p.trustedNow.add(m.user_id);
    else p.membersNow.add(m.user_id);
  }
  const until = (user: string | null | undefined, at: number) => {
    if (user && Number.isFinite(at)) p.ownedUntil.set(user, Math.max(p.ownedUntil.get(user) ?? 0, at));
  };
  for (const i of await rows(
    db.prepare(`SELECT invited_by, accepted_by, role, accepted_at FROM company_invite WHERE company_id = ? AND accepted_at IS NOT NULL AND role IN ('owner', 'admin')`).bind(companyId).all<{ invited_by: string; accepted_by: string | null; role: string; accepted_at: number }>(),
    "company_invite"
  )) {
    if (i.role === "owner") until(i.invited_by, Number(i.accepted_at));
    else if (i.accepted_by) p.joinedAdmin.add(i.accepted_by);
  }
  for (const t of await rows(db.prepare(`SELECT at, detail FROM company_audit WHERE company_id = ? AND action = 'transfer.accept' AND ok = 1`).bind(companyId).all<{ at: string; detail: string | null }>(), "company_audit")) {
    try {
      until(JSON.parse(t.detail || "{}").from, Date.parse(t.at));
    } catch {}
  }
  return p;
}

/** Whether this user was trusted when a call of theirs ran at `at` (ms). */
export function trustedAt(p: People, user: string | null | undefined, at: number): boolean {
  if (!user) return false;
  if (p.trustedNow.has(user)) return true;
  if ((p.ownedUntil.get(user) ?? 0) >= at) return true;
  return p.joinedAdmin.has(user) && !p.membersNow.has(user);
}

/** The calls that made versions by someone not trusted then, from the
 *  company's call log and activity. Throws when D1 can't be read. */
export async function untrustedCalls(db: D1Database, companyId: string): Promise<UntrustedCall[]> {
  const p = await people(db, companyId);
  const tools = VERSION_TOOLS.map((t) => `'${t}'`).join(", ");
  const out: UntrustedCall[] = [];
  const add = (tool: string, args: string | null, from: number, to: number) => {
    const c = versionCall(tool, args);
    if (c && Number.isFinite(from) && Number.isFinite(to)) out.push({ ...c, from, to });
  };
  for (const r of await rows(
    db
      .prepare(`SELECT mc.tool, mc.args, mc.at, mc.ms, g.user_id FROM mcp_call mc LEFT JOIN mcp_grant g ON g.id = mc.grant_id WHERE mc.company_id = ? AND mc.ok = 1 AND mc.tool IN (${tools})`)
      .bind(companyId)
      .all<{ tool: string; args: string | null; at: string; ms: number; user_id: string | null }>(),
    "mcp_call"
  )) {
    const at = Date.parse(r.at);
    if (!trustedAt(p, r.user_id, at)) add(r.tool, r.args, at - MATCH_MS, at + (Number(r.ms) || 0) + MATCH_MS);
  }
  for (const r of await rows(
    db
      .prepare(`SELECT action, detail, at, actor_id, via FROM company_audit WHERE company_id = ? AND ok = 1 AND action IN (${tools}) AND actor_kind IN ('mcp', 'user')`)
      .bind(companyId)
      .all<{ action: string; detail: string | null; at: string; actor_id: string | null; via: string | null }>(),
    "company_audit"
  )) {
    const at = Date.parse(r.at);
    if (trustedAt(p, r.actor_id, at)) continue;
    // A page records after the work (start-build.ts putLive), a connection at its start
    if (r.via === "page") add(r.action, r.detail, at - AUDIT_MATCH_MS, at + MATCH_MS);
    else add(r.action, r.detail, at - MATCH_MS, at + AUDIT_MATCH_MS);
  }
  return out;
}

/** An old version's role: "member" when an untrusted call for its app (or
 *  with arguments that can't be read) ran when it was made, else "legacy". */
export function legacyRole(calls: UntrustedCall[], v: { app: string; env: string; created_at: string }): VersionRole {
  const at = Date.parse(v.created_at);
  if (!Number.isFinite(at)) return "member";
  const live = v.env === "production";
  return calls.some((c) => (live ? c.production : c.preview) && (c.app === v.app || c.app === "*") && c.from <= at && at <= c.to) ? "member" : "legacy";
}

/** An old version to judge: whether it is what the app serves now, and
 *  what it would run without as a member's (apps.ts withheldOf) */
export interface OldVersion {
  id: string;
  app: string;
  env: string;
  created_at: string;
  current?: boolean;
  needs?: string[];
}

/** The role of each old version (apps.ts readTrust), in its order. With
 *  record: a live version that now runs without its secrets or live key is
 *  in the company's activity, so the owner learns it (never silent; the
 *  next listApps, promoteApp and stripeStatus say it too). */
export async function judgeOldVersions(db: D1Database, companyId: string, versions: OldVersion[], o: { record?: boolean } = {}): Promise<VersionRole[]> {
  const calls = await untrustedCalls(db, companyId);
  const roles = versions.map((v) => legacyRole(calls, v));
  if (o.record) {
    for (const [i, v] of versions.entries()) {
      if (roles[i] !== "member" || !v.current || v.env !== "production" || !v.needs?.length) continue;
      await recordAudit(db, {
        companyId,
        kind: "system",
        action: "app.withheld",
        detail: JSON.stringify({ app: v.app, version: v.id, withheld: v.needs, why: "put live by someone who isn't an admin or the owner", fix: "an admin or the owner re-promotes it to restore them" }).slice(0, 400)
      });
    }
  }
  return roles;
}
