// The company's activity: who did what (multiplayer v1, step 2:
// Firmkit company files: research/multiplayer-and-team.md §2; migration 0085). One row per change,
// written where the change is made:
// - mcp.ts: every tool call on a company that isn't a read (refused ones
//   too, ok 0), by the person whose connection made it;
// - uploads (mcp-upload.ts, mcp-upload-files.ts), a secret pasted on its
//   link (mcp-secret.ts), a social account connected (social-connect.ts);
// - a card decided on a confirm link (stripe-approval-link.ts) or on a
//   colleague's link (social-team.ts);
// - an invite accepted, a handover accepted (mcp-members.ts).
// The members tool's action "activity" reads it: the owner and admins see
// everyone's, a member only their own. Kept AUDIT_DAYS, deleted with the
// company. Writing never fails the change it records (best effort, logged),
// and before migration 0085 nothing is written.
//
// Each row also has how the session behind it signed in (signed_in, migration
// 0215; SignIn below): worked out here from the grant (signInOf) or given by
// the route, never from via, which holds the name an AI app gave itself, so
// any app can call itself "Claude (auto-connect, acme)". Rows from before it
// have none (null: shown as unknown, never guessed); before 0215 is applied
// rows are written and read without it.
import { AUTO_CLIENT_ID, EVAL_CLIENT_ID, STATIC_CLIENT_ID } from "../mcp/client-ids";
import { TRIAL_CLIENT_ID } from "../mcp/trial-rules";

export const AUDIT_DAYS = 365;
/** Rows one "activity" answer shows at most */
export const ACTIVITY_MAX = 100;

export type AuditActorKind = "mcp" | "user" | "colleague" | "system";

/** How a session signed in: an AI connection by the company's Claude
 *  organisation, one a person signed in themselves, with a connection token,
 *  an agent trial's, an eval run's; a person signed in on our website, or in
 *  one of the company's apps; a link that works without signing in; ourselves
 *  (a cron, our own admin). */
export type SignIn = "auto-connect" | "sign-in" | "API token" | "agent trial" | "eval run" | "website" | "app sign-in" | "link, no sign-in" | "system";

const OF_CLIENT: Record<string, SignIn> = { [AUTO_CLIENT_ID]: "auto-connect", [STATIC_CLIENT_ID]: "API token", [TRIAL_CLIENT_ID]: "agent trial", [EVAL_CLIENT_ID]: "eval run" };
/** An AI connection's, by its grant's client_id. Those four are given by our
 *  own code only: a client that registers gets a random id or its https
 *  address (mcp-oauth.ts), so none can take one. */
export const signInOf = (clientId: string): SignIn => (Object.prototype.hasOwnProperty.call(OF_CLIENT, clientId) ? OF_CLIENT[clientId] : "sign-in");

/** An AI connection's, by its grant's id (null: no such grant, or not read) */
export async function signInOfGrant(db: D1Database, grantId: string | null | undefined): Promise<SignIn | null> {
  const g = grantId ? await db.prepare(`SELECT client_id FROM mcp_grant WHERE id = ?`).bind(grantId).first<{ client_id: string }>().catch(() => null) : null;
  return g ? signInOf(g.client_id) : null;
}

export interface AuditEntry {
  companyId: string;
  kind: AuditActorKind;
  /** user id (mcp, user) */
  actorId?: string | null;
  /** their email (a colleague: their name) */
  label?: string | null;
  /** the connection's client name (as it calls itself), "link" or "page" */
  via?: string | null;
  /** how their session signed in, as our server knows it (null: not known) */
  signedIn: SignIn | null;
  action: string;
  detail?: string | null;
  ok?: boolean;
  at?: string;
}

/** A query on company_audit before migration 0085 is applied. */
export const auditMissing = (e: unknown): boolean => /no such table: (main\.)?company_audit/i.test(String((e as Error)?.message ?? e));

/** A query with signed_in before migration 0215 is applied. */
export const signedInMissing = (e: unknown): boolean => /no such column: \S*signed_in|no column named signed_in/i.test(String((e as Error)?.message ?? e));

const cut = (v: unknown, max: number): string | null => (typeof v === "string" && v ? v.slice(0, max) : null);

/** The INSERT for one entry; signIn false: before migration 0215 */
function auditStatement(db: D1Database, e: AuditEntry, signIn: boolean): D1PreparedStatement {
  return db
    .prepare(`INSERT INTO company_audit (at, company_id, actor_kind, actor_id, actor_label, via, action, detail, ok${signIn ? ", signed_in" : ""}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?${signIn ? ", ?" : ""})`)
    .bind(e.at || new Date().toISOString(), e.companyId, e.kind, cut(e.actorId, 100), cut(e.label, 320), cut(e.via, 64), String(e.action).slice(0, 64), cut(e.detail, 400), e.ok === false ? 0 : 1, ...(signIn ? [e.signedIn ?? null] : []));
}

/** Record one entry; never throws (the change it records already happened). */
export async function recordAudit(db: D1Database, e: AuditEntry): Promise<void> {
  if (!e.companyId) return;
  try {
    await auditStatement(db, e, true)
      .run()
      .catch((err) => (signedInMissing(err) ? auditStatement(db, e, false).run() : Promise.reject(err)));
  } catch (err) {
    if (!auditMissing(err)) console.error("audit write failed", e.action, String((err as Error)?.message || err).slice(0, 160));
  }
}

/** The email of a user, for an entry's label (null when unknown). */
export async function emailOf(db: D1Database, userId: string): Promise<string | null> {
  if (!userId) return null;
  const u = await db.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<{ email: string | null }>().catch(() => null);
  return u?.email || null;
}

/** Record a change made through a connection's link or upload (the person
 *  whose connection it is: an upload, a secret pasted, an account
 *  connected); never throws. signedIn: when they did it signed in on our
 *  page, not over the connection. */
export async function recordGrantAudit(db: D1Database, grantId: string, e: Omit<AuditEntry, "kind" | "actorId" | "label" | "signedIn"> & { signedIn?: SignIn }): Promise<void> {
  const g = await db
    .prepare(`SELECT g.user_id, g.client_id, u.email FROM mcp_grant g LEFT JOIN "user" u ON u.id = g.user_id WHERE g.id = ?`)
    .bind(grantId)
    .first<{ user_id: string; client_id: string; email: string | null }>()
    .catch(() => null);
  await recordAudit(db, { ...e, kind: "mcp", actorId: g?.user_id ?? null, label: g?.email ?? null, signedIn: e.signedIn ?? (g ? signInOf(g.client_id) : null) });
}

export interface ActivityRow {
  id: number;
  at: string;
  who: string;
  /** what the connection calls itself: not checked */
  via: string | null;
  /** checked by us; null: a row from before we kept it */
  signedIn: string | null;
  action: string;
  detail: string | null;
  ok: boolean;
}

/** The company's activity, newest first: everyone's, or one person's
 *  (onlyActor: a user id). null: migration 0085 isn't applied. */
export async function readActivity(
  db: D1Database,
  companyId: string,
  opts: { onlyActor?: string | null; limit?: number; before?: number | null; actions?: string[] | null; okOnly?: boolean } = {}
): Promise<ActivityRow[] | null> {
  const limit = Math.max(1, Math.min(ACTIVITY_MAX, Math.floor(opts.limit ?? 50)));
  const where = ["a.company_id = ?"];
  const binds: unknown[] = [companyId];
  if (typeof opts.onlyActor === "string") (where.push("a.actor_id = ?"), binds.push(opts.onlyActor));
  if (typeof opts.before === "number" && Number.isFinite(opts.before)) (where.push("a.id < ?"), binds.push(Math.floor(opts.before)));
  const actions = (opts.actions ?? []).slice(0, 20).map((a) => a.slice(0, 64));
  if (actions.length) (where.push(`a.action IN (${actions.map(() => "?").join(", ")})`), binds.push(...actions));
  if (opts.okOnly) where.push("a.ok = 1");
  const read = (signIn: string) =>
    db
      .prepare(
        `SELECT a.id, a.at, a.actor_kind, a.actor_label, u.email AS now_email, a.via, ${signIn} AS signed_in, a.action, a.detail, a.ok
           FROM company_audit a LEFT JOIN "user" u ON u.id = a.actor_id
          WHERE ${where.join(" AND ")}
          ORDER BY a.id DESC LIMIT ${limit}`
      )
      .bind(...binds)
      .all<{ id: number; at: string; actor_kind: string; actor_label: string | null; now_email: string | null; via: string | null; signed_in: string | null; action: string; detail: string | null; ok: number }>();
  try {
    const { results } = await read("a.signed_in").catch((e) => (signedInMissing(e) ? read("NULL") : Promise.reject(e)));
    return (results ?? []).map((r) => ({
      id: Number(r.id),
      at: r.at,
      who:
        r.actor_kind === "colleague"
          ? `${r.actor_label || "a colleague"} (colleague's link)`
          : r.actor_kind === "system"
            ? r.actor_label || "OpenPolsia"
            : r.actor_label || r.now_email || "someone who left",
      via: r.via,
      signedIn: r.signed_in,
      action: r.action,
      detail: r.detail,
      ok: r.ok !== 0
    }));
  } catch (e) {
    if (auditMissing(e)) return null;
    throw e;
  }
}

/** A company is deleted: its activity goes, and its AI attestations (customer-data.ts). */
export async function forgetAudit(db: D1Database, companyId: string): Promise<void> {
  try {
    await db.prepare(`DELETE FROM company_audit WHERE company_id = ?`).bind(companyId).run();
  } catch (e) {
    if (!auditMissing(e)) throw e;
  }
  await db.prepare(`DELETE FROM ai_attestation WHERE company_id = ?`).bind(companyId).run().catch(() => {});
}
