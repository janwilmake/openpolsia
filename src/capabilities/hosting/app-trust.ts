// Who put an app version where it is (app_version.by_role, apps.ts): an
// app's secrets, its live Stripe key and its phone key reach only versions
// an admin or the owner deployed (a preview) or put live (production); a
// member's deploy is a preview that runs without them (security fix of 15
// December 2026: members deploy only to preview).
//
// Versions from before the role was recorded (by_role NULL) are judged once,
// each on its own, by the company's history: the call log (mcp_call, 30
// days, with each call's duration: members came on 7 December, migration
// 0072) and the activity (company_audit, a year, since 8 December). The
// calls that ran when a version was made (MATCH_MS around them), for its
// app, say whose it is (verdict):
// - one that went through, by someone not trusted then: "member";
// - else one that went through by someone trusted: "legacy", it keeps its
//   secrets;
// - else the calls that ended in an error, the same way: a deploy can fail
//   after it made its version;
// - none: a copy upgradeRuntime made before copies kept their first time is
//   judged as the earlier live version of the same code; else "legacy",
//   and the admin's dry run lists it as "unmatched" to check by hand.
// So a member's promote of v1 doesn't touch the owner's v5 later. A call
// whose arguments can't be read counts for whichever app's version it
// matches. A copy (app_version.made), and an app moved here, is judged by
// when, in which company and under which name it was first made.
//
// Trusted then: the owner or an admin now; a former owner while they owned
// it (accepted owner invites and handovers: a concierge build Jan put live
// as the owner stays trusted after he leaves), not as a member before; and
// who joined as an admin, from then on, unless they are a member now. A
// failed read decides nothing: asked again later, and until then those
// versions run without secrets.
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
/** Members exist since this day (migration 0072): older versions are the owner's */
export const MEMBERS_SINCE = Date.parse("2026-12-07T00:00:00Z");

const VERSION_TOOLS = ["deployApp", "promoteApp"];

/** What one logged call made: null when it made no version (a rollback
 *  puts an existing one back). app "*": its arguments can't be read. */
export function versionCall(tool: string, rawArgs: string | null): { app: string; preview: boolean; production: boolean } | null {
  if (!VERSION_TOOLS.includes(tool)) return null;
  let args: Record<string, unknown> | null = null;
  try {
    const v = rawArgs ? JSON.parse(rawArgs) : null;
    args = v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    args = null;
  }
  // (trimmed as deploy() does; the log has it as it was sent)
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const app = (args && (text(args.app) || text(args.name))) || "*";
  if (tool === "deployApp") {
    // goLive unknown (args unreadable): live too
    const live = !args || (args.goLive !== undefined && args.goLive !== false);
    return { app, preview: true, production: live };
  }
  // promoteApp with back: true is a rollback (the Firmkit surface logs it as rollbackApp)
  if (args && args.back === true) return null;
  return { app, preview: false, production: true };
}

/** One call that may have made versions: one made between from and to is
 *  its. trusted: by someone trusted then; ok: it went through */
export interface MakerCall {
  app: string;
  preview: boolean;
  production: boolean;
  from: number;
  to: number;
  trusted: boolean;
  ok: boolean;
}

/** Who could be trusted, and when */
export interface People {
  trustedNow: Set<string>;
  membersNow: Set<string>;
  /** Became the owner (start) or handed it over (else), at (ms) */
  owned: Map<string, { at: number; start: boolean }[]>;
  /** Joined as an admin (an accepted admin invite), at (ms) */
  joinedAdmin: Map<string, number>;
}

const missing = (e: unknown, tables: string) => new RegExp(`no such table: (main\\.)?(${tables})`, "i").test(String((e as Error)?.message ?? e));
const rows = async <T>(q: Promise<{ results?: T[] }>, tables: string): Promise<T[]> =>
  q.then((r) => r.results ?? []).catch((e) => {
    if (missing(e, tables)) return [] as T[];
    throw e;
  });

async function people(db: D1Database, companyId: string): Promise<People> {
  const p: People = { trustedNow: new Set(), membersNow: new Set(), owned: new Map(), joinedAdmin: new Map() };
  const owner = await db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string }>();
  if (owner?.user_id) p.trustedNow.add(owner.user_id);
  for (const m of await rows(db.prepare(`SELECT user_id, role FROM company_member WHERE company_id = ?`).bind(companyId).all<{ user_id: string; role: string }>(), "company_member")) {
    if (m.role === "admin") p.trustedNow.add(m.user_id);
    else p.membersNow.add(m.user_id);
  }
  const handover = (from: unknown, to: unknown, at: number) => {
    if (!Number.isFinite(at)) return;
    for (const [user, start] of [[from, false], [to, true]] as const) {
      if (typeof user === "string" && user) p.owned.set(user, [...(p.owned.get(user) ?? []), { at, start }]);
    }
  };
  for (const i of await rows(
    db.prepare(`SELECT invited_by, accepted_by, role, accepted_at FROM company_invite WHERE company_id = ? AND accepted_at IS NOT NULL AND role IN ('owner', 'admin')`).bind(companyId).all<{ invited_by: string; accepted_by: string | null; role: string; accepted_at: number }>(),
    "company_invite"
  )) {
    const at = Number(i.accepted_at);
    if (i.role === "owner") handover(i.invited_by, i.accepted_by, at);
    else if (i.accepted_by) p.joinedAdmin.set(i.accepted_by, Math.min(p.joinedAdmin.get(i.accepted_by) ?? Infinity, at));
  }
  for (const t of await rows(
    db.prepare(`SELECT at, actor_id, detail FROM company_audit WHERE company_id = ? AND action = 'transfer.accept' AND actor_kind = 'user' AND ok = 1`).bind(companyId).all<{ at: string; actor_id: string | null; detail: string | null }>(),
    "company_audit"
  )) {
    let from: unknown = null;
    try {
      from = JSON.parse(t.detail || "{}").from;
    } catch {}
    handover(from, t.actor_id, Date.parse(t.at));
  }
  return p;
}

/** Whether this user was trusted when a call of theirs ran at `at` (ms). */
export function trustedAt(p: People, user: string | null | undefined, at: number): boolean {
  if (!user) return false;
  if (p.trustedNow.has(user)) return true;
  const owned = [...(p.owned.get(user) ?? [])].sort((a, b) => a.at - b.at);
  if (owned.length) {
    // The last change before the call; before all of them: who handed it
    // over first had it from the start
    const last = owned.filter((c) => c.at <= at).pop();
    if (last ? last.start : !owned[0].start) return true;
  }
  return at >= (p.joinedAdmin.get(user) ?? Infinity) && !p.membersNow.has(user);
}

/** The calls that may have made versions in a company, by its call log and
 *  activity. also: the people of the company an app moved to since (the
 *  same owner's). Throws when D1 can't be read. */
export async function makerCalls(db: D1Database, companyId: string, also?: People): Promise<MakerCall[]> {
  const p = await people(db, companyId);
  const trusted = (user: string | null, at: number) => trustedAt(p, user, at) || (!!also && trustedAt(also, user, at));
  const tools = VERSION_TOOLS.map((t) => `'${t}'`).join(", ");
  const out: MakerCall[] = [];
  const add = (tool: string, args: string | null, from: number, to: number, by: { trusted: boolean; ok: boolean }) => {
    const c = versionCall(tool, args);
    if (c && Number.isFinite(from) && Number.isFinite(to)) out.push({ ...c, from, to, ...by });
  };
  const audit = await rows(
    db
      .prepare(`SELECT action, detail, at, actor_id, actor_kind, ok FROM company_audit WHERE company_id = ? AND action IN (${tools}) AND actor_kind IN ('mcp', 'user')`)
      .bind(companyId)
      .all<{ action: string; detail: string | null; at: string; actor_id: string | null; actor_kind: string; ok: number }>(),
    "company_audit"
  );
  // The same call in both (the same start): the call log knows how long it
  // took, the activity who made it when the connection is gone since
  const logged = new Set<string>();
  for (const r of await rows(
    db
      .prepare(`SELECT mc.tool, mc.args, mc.at, mc.ms, mc.ok, g.user_id FROM mcp_call mc LEFT JOIN mcp_grant g ON g.id = mc.grant_id WHERE mc.company_id = ? AND mc.tool IN (${tools})`)
      .bind(companyId)
      .all<{ tool: string; args: string | null; at: string; ms: number; ok: number; user_id: string | null }>(),
    "mcp_call"
  )) {
    const at = Date.parse(r.at);
    const user = r.user_id ?? audit.find((x) => x.actor_kind === "mcp" && x.action === r.tool && x.at === r.at)?.actor_id ?? null;
    logged.add(`${r.tool} ${r.at} ${user}`);
    add(r.tool, r.args, at - MATCH_MS, at + (Number(r.ms) || 0) + MATCH_MS, { trusted: trusted(user, at), ok: !!r.ok });
  }
  for (const r of audit) {
    if (r.actor_kind === "mcp" && logged.has(`${r.action} ${r.at} ${r.actor_id}`)) continue;
    const at = Date.parse(r.at);
    const by = { trusted: trusted(r.actor_id, at), ok: !!r.ok };
    // A page records after the work (start-build.ts putLive), a connection
    // at its start (by actor_kind: via is a name the client chose)
    if (r.actor_kind === "user") add(r.action, r.detail, at - AUDIT_MATCH_MS, at + MATCH_MS, by);
    else add(r.action, r.detail, at - MATCH_MS, at + AUDIT_MATCH_MS, by);
  }
  return out;
}

/** Whose a version is by the calls that ran when it was made (see the
 *  top), or null: none did. */
export function verdict(calls: MakerCall[], v: { app: string; env: string; at: number }): "member" | "legacy" | null {
  const live = v.env === "production";
  const hits = calls.filter((c) => (live ? c.production : c.preview) && (c.app === v.app || c.app === "*") && c.from <= v.at && v.at <= c.to);
  for (const ok of [true, false]) {
    const these = hits.filter((c) => c.ok === ok);
    if (these.length) return these.some((c) => !c.trusted) ? "member" : "legacy";
  }
  return null;
}

/** An old version to judge (apps.ts oldVersions) */
export interface OldVersion {
  id: string;
  app: string;
  env: string;
  created_at: string;
  source_version?: string | null;
  /** Where it was first made, for a copy: JSON {at, in: company, app} */
  made?: string | null;
  /** "live": served now; "rollback": an older live one a rollback can put back */
  where?: string;
  /** What it would run without as a member's */
  needs?: string[];
}

interface Judged {
  role: VersionRole;
  /** No call of the history ran when it was made */
  unmatched: boolean;
  at: number;
  from?: string;
}

async function judge(db: D1Database, companyId: string, versions: OldVersion[]): Promise<Judged[]> {
  const here = await people(db, companyId);
  const logs = new Map<string, MakerCall[]>();
  const found: { at: number; from?: string; is: "member" | "legacy" | null }[] = [];
  for (const v of versions) {
    let made: { at?: string; in?: string; app?: string } = {};
    try {
      made = JSON.parse(v.made || "{}") || {};
    } catch {}
    const at = Date.parse(made.at || v.created_at);
    const from = made.in || companyId;
    let calls = logs.get(from);
    if (!calls) logs.set(from, (calls = await makerCalls(db, from, from === companyId ? undefined : here)));
    found.push({ at, ...(from === companyId ? {} : { from }), is: Number.isFinite(at) ? verdict(calls, { app: made.app || v.app, env: v.env, at }) : "member" });
  }
  return versions.map((v, i) => {
    const f = found[i];
    let is = f.is;
    if (!is && v.env === "production" && v.source_version) {
      // A copy of the live version before it, made without its first time: the latest earlier one of the same code
      let at = -Infinity;
      for (const [j, o] of versions.entries()) {
        const g = found[j];
        if (j !== i && g.is && o.app === v.app && o.env === v.env && o.source_version === v.source_version && g.at < f.at && g.at > at) (at = g.at), (is = g.is);
      }
    }
    return { role: is ?? "legacy", unmatched: !is, at: f.at, from: f.from };
  });
}

/** The role of each old version (apps.ts readTrust), in its order. With
 *  record: a live version that now runs without its secrets or live key is
 *  in the company's activity, so the owner learns it (never silent; the
 *  next listApps, promoteApp and stripeStatus say it too). */
export async function judgeOldVersions(db: D1Database, companyId: string, versions: OldVersion[], o: { record?: boolean } = {}): Promise<VersionRole[]> {
  const roles = (await judge(db, companyId, versions)).map((j) => j.role);
  if (o.record) {
    for (const [i, v] of versions.entries()) {
      if (roles[i] !== "member" || v.where !== "live" || !v.needs?.length) continue;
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

/** One version of the admin's dry run */
export interface DryRunVersion {
  app: string;
  version: string;
  /** "live", or "rollback": what a rollback (or more of them) puts back */
  where: string;
  /** "member": would run without `withheld`; "unmatched": keeps them, but
   *  nothing in the history says who made it: to check by hand */
  status: "member" | "unmatched";
  created_at: string;
  withheld: string[];
  /** The app came from another company (from: which, when it is known) */
  moved?: true;
  from?: string;
}

/** What judging would do to the versions that are live or a rollback away
 *  and have something to lose. Nothing is written. */
export async function trustDryRun(db: D1Database, companyId: string, versions: OldVersion[]): Promise<DryRunVersion[]> {
  const judged = await judge(db, companyId, versions);
  return versions.flatMap((v, i) => {
    const j = judged[i];
    const status = j.role === "member" ? "member" : j.unmatched && j.at >= MEMBERS_SINCE ? "unmatched" : null;
    if (!status || !v.where || !v.needs?.length) return [];
    // (a moved version's id is its old one with the move's tag: app-move-steps.ts)
    const moved = !!j.from || v.id.length > 36;
    return [{ app: v.app, version: v.id, where: v.where, status, created_at: v.created_at, withheld: v.needs, ...(moved ? { moved: true as const } : {}), ...(j.from ? { from: j.from } : {}) }];
  });
}
