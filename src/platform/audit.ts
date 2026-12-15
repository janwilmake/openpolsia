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

export const AUDIT_DAYS = 365;
/** Rows one "activity" answer shows at most */
export const ACTIVITY_MAX = 100;

export type AuditActorKind = "mcp" | "user" | "colleague" | "system";

export interface AuditEntry {
  companyId: string;
  kind: AuditActorKind;
  /** user id (mcp, user) */
  actorId?: string | null;
  /** their email (a colleague: their name) */
  label?: string | null;
  /** the connection's client name, "link" or "page" */
  via?: string | null;
  action: string;
  detail?: string | null;
  ok?: boolean;
  at?: string;
}

/** A query on company_audit before migration 0085 is applied. */
export const auditMissing = (e: unknown): boolean => /no such table: (main\.)?company_audit/i.test(String((e as Error)?.message ?? e));

const cut = (v: unknown, max: number): string | null => (typeof v === "string" && v ? v.slice(0, max) : null);

/** The INSERT for one entry (for a caller's own batch). */
export function auditStatement(db: D1Database, e: AuditEntry): D1PreparedStatement {
  return db
    .prepare(`INSERT INTO company_audit (at, company_id, actor_kind, actor_id, actor_label, via, action, detail, ok) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(e.at || new Date().toISOString(), e.companyId, e.kind, cut(e.actorId, 100), cut(e.label, 320), cut(e.via, 64), String(e.action).slice(0, 64), cut(e.detail, 400), e.ok === false ? 0 : 1);
}

/** Record one entry; never throws (the change it records already happened). */
export async function recordAudit(db: D1Database, e: AuditEntry): Promise<void> {
  if (!e.companyId) return;
  try {
    await auditStatement(db, e).run();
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
 *  connected); never throws. */
export async function recordGrantAudit(db: D1Database, grantId: string, e: Omit<AuditEntry, "kind" | "actorId" | "label">): Promise<void> {
  const g = await db
    .prepare(`SELECT g.user_id, u.email FROM mcp_grant g LEFT JOIN "user" u ON u.id = g.user_id WHERE g.id = ?`)
    .bind(grantId)
    .first<{ user_id: string; email: string | null }>()
    .catch(() => null);
  await recordAudit(db, { ...e, kind: "mcp", actorId: g?.user_id ?? null, label: g?.email ?? null });
}

export interface ActivityRow {
  id: number;
  at: string;
  who: string;
  via: string | null;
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
  try {
    const { results } = await db
      .prepare(
        `SELECT a.id, a.at, a.actor_kind, a.actor_label, u.email AS now_email, a.via, a.action, a.detail, a.ok
           FROM company_audit a LEFT JOIN "user" u ON u.id = a.actor_id
          WHERE ${where.join(" AND ")}
          ORDER BY a.id DESC LIMIT ${limit}`
      )
      .bind(...binds)
      .all<{ id: number; at: string; actor_kind: string; actor_label: string | null; now_email: string | null; via: string | null; action: string; detail: string | null; ok: number }>();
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
      action: r.action,
      detail: r.detail,
      ok: r.ok !== 0
    }));
  } catch (e) {
    if (auditMissing(e)) return null;
    throw e;
  }
}

/** The daily cron: entries older than AUDIT_DAYS go. */
export async function pruneAudit(db: D1Database, now = Date.now()): Promise<void> {
  try {
    await db.prepare(`DELETE FROM company_audit WHERE at < ?`).bind(new Date(now - AUDIT_DAYS * 86400_000).toISOString()).run();
  } catch (e) {
    if (!auditMissing(e)) throw e;
  }
  // AI attestations (customer-data.ts): kept as long as the activity
  await db.prepare(`DELETE FROM ai_attestation WHERE at < ?`).bind(new Date(now - AUDIT_DAYS * 86400_000).toISOString()).run().catch(() => {});
}

/** A company is deleted: its activity goes, its AI attestations
 *  (customer-data.ts) and its DPA acceptances (company-dpa.ts). */
export async function forgetAudit(db: D1Database, companyId: string): Promise<void> {
  try {
    await db.prepare(`DELETE FROM company_audit WHERE company_id = ?`).bind(companyId).run();
  } catch (e) {
    if (!auditMissing(e)) throw e;
  }
  await db.prepare(`DELETE FROM ai_attestation WHERE company_id = ?`).bind(companyId).run().catch(() => {});
  await db.prepare(`DELETE FROM company_dpa WHERE company_id = ?`).bind(companyId).run().catch(() => {});
}
