// Eval companies: made by the admin API (POST /admin/api/eval/company) to
// run test scenarios against the company AI (scripts/eval.mjs). They belong
// to two internal users, one per plan tier (billing is per user), that no
// one can sign in as (no Google account row) and whose email addresses are
// on a reserved, undeliverable domain (.invalid). Their companies are listed
// in eval_company (migration 0025), which outlives the company itself.
//
// Kept apart from everything about customers:
// - metrics, the daily report and the health check leave out their usage,
//   task outcomes and the eval users (the SQL helpers below);
// - billing: the eval users have no Stripe customer; their user_billing row
//   is written here, never by Stripe;
// - email: the AI's sendMail and approved reply cards in an eval company are
//   stored but never sent (mail dry run, see mail.ts and company-do.ts);
// - no setup tasks, weekly update, email or growth routine are made for them.
// No imports, so the checks can run it without the Workers runtime.

export type EvalTier = "free" | "paid";

/** The internal owners of eval companies, one per tier. */
export const EVAL_USER_IDS: Record<EvalTier, string> = {
  free: "openpolsia_eval_free",
  paid: "openpolsia_eval_paid"
};
export const EVAL_USER_EMAILS: Record<EvalTier, string> = {
  free: "eval-free@evals.openpolsia.invalid",
  paid: "eval-paid@evals.openpolsia.invalid"
};

const ids = Object.values(EVAL_USER_IDS)
  .map((id) => `'${id}'`)
  .join(", ");

/** SQL: true when the user id in `col` is not an eval user. */
export const notEvalUser = (col: string) => `${col} NOT IN (${ids})`;

/** SQL: true when the company id in `col` is not (and never was) an eval
 *  company. NULL company ids count as customers' (as before). */
export const notEvalCompany = (col: string) => `(${col} IS NULL OR ${col} NOT IN (SELECT id FROM eval_company))`;

export const EVAL_MAX_DOCUMENTS = 20;
export const EVAL_MAX_DOCUMENT_CHARS = 1_500_000;

/** An eval company's seed documents, checked (the admin API checks them
 *  before it makes anything): at most 20, each a title and text content. */
export function evalDocuments(v: unknown): { list: { title: string; content: string }[] } | { error: string } {
  if (v === undefined || v === null) return { list: [] };
  if (!Array.isArray(v)) return { error: "documents must be a list" };
  if (v.length > EVAL_MAX_DOCUMENTS) return { error: `at most ${EVAL_MAX_DOCUMENTS} documents` };
  const list: { title: string; content: string }[] = [];
  for (const [i, d] of v.entries()) {
    const title = typeof d?.title === "string" ? d.title.trim() : "";
    if (!title || title.length > 300) return { error: `documents[${i}] needs a title (at most 300 characters)` };
    if (typeof d.content !== "string") return { error: `documents[${i}] needs text content` };
    if (d.content.length > EVAL_MAX_DOCUMENT_CHARS) return { error: `documents[${i}] is too large` };
    list.push({ title, content: d.content });
  }
  return { list };
}

/** Whether eval_company exists yet (migration 0025): checked once per
 *  isolate (again after a minute while it doesn't), so a deploy before the
 *  migration keeps the metrics, the daily report and the health check
 *  working (there are no eval companies then anyway). */
const evalTable = new WeakMap<object, { ok: boolean; at: number }>();
export async function hasEvalTable(db: D1Database): Promise<boolean> {
  const known = evalTable.get(db);
  if (known && (known.ok || Date.now() - known.at < 60_000)) return known.ok;
  let ok = false;
  try {
    await db.prepare("SELECT 1 FROM eval_company LIMIT 1").first();
    ok = true;
  } catch {}
  evalTable.set(db, { ok, at: Date.now() });
  return ok;
}

/** notEvalCompany when eval_company exists, else always true ("1"). */
export async function customerCompanyFilter(db: D1Database): Promise<(col: string) => string> {
  return (await hasEvalTable(db)) ? notEvalCompany : () => "1";
}

/** Usage kinds of AI runs started from the admin API (chat turns and tasks
 *  on any company): never charged to the founder, and kept out of the
 *  customers' chat and task numbers. */
export const ADMIN_USAGE_KINDS = ["admin_chat", "admin_task"] as const;
export type AdminUsageKind = (typeof ADMIN_USAGE_KINDS)[number];

export function isEvalTier(v: unknown): v is EvalTier {
  return v === "free" || v === "paid";
}

/** The SQL statements that create (or keep) the eval user of a tier and its
 *  billing row. Free: lots of task credits, so tasks the AI makes in an eval
 *  company keep running; paid: an "active" subscription covering many
 *  companies (no Stripe ids, so nothing syncs it). */
export function evalUserStatements(tier: EvalTier, now: string): { sql: string; args: unknown[] }[] {
  const id = EVAL_USER_IDS[tier];
  return [
    {
      sql: `INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`,
      args: [id, `OpenPolsia evals (${tier})`, EVAL_USER_EMAILS[tier], now, now]
    },
    {
      sql: `INSERT INTO user_billing (user_id, task_credits, tasks_used, subscription_status, subscribed_company_count) VALUES (?, 1000000, 0, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET task_credits = 1000000, tasks_used = 0, subscription_status = excluded.subscription_status, subscribed_company_count = excluded.subscribed_company_count`,
      args: [id, tier === "paid" ? "active" : "none", tier === "paid" ? 1000 : 0]
    }
  ];
}
