// Eval companies: made by the admin API (POST /admin/api/eval/company) to
// run the skill eval scenarios with the founder's Claude (scripts/evals/run.mjs). They belong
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

/** SQL: true when the user id in `col` is not an eval user, nor an agent
 *  trial's placeholder user (mcp-trial.ts: trial-<id>@trial.invalid, gone
 *  once the trial is claimed or ends), so reports and funnels count founders
 *  only. */
export const notEvalUser = (col: string) => `(${col} NOT IN (${ids}) AND ${col} NOT IN (SELECT id FROM "user" WHERE email LIKE '%@trial.invalid'))`;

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

/** Usage kinds of AI runs started from the admin API (chat turns and tasks
 *  on any company): never charged to the founder, and kept out of the
 *  customers' chat and task numbers. */
export const ADMIN_USAGE_KINDS = ["admin_chat", "admin_task"] as const;
export type AdminUsageKind = (typeof ADMIN_USAGE_KINDS)[number];

export function isEvalTier(v: unknown): v is EvalTier {
  return v === "free" || v === "paid";
}

/** The SQL statements that create (or keep) the eval user of a tier and its
 *  billing rows. paid: it passes the gate (pricing.ts AUTO_CHARGE_READY_SQL)
 *  by a monthly top-up that is only here: no Stripe ids and no
 *  auto-recharge, so nothing can charge or sync it, and no credit is ever
 *  added by itself (past the account's free allowance: an adjustment,
 *  POST /admin/api/wallet/:user/adjust). */
export function evalUserStatements(tier: EvalTier, now: string): { sql: string; args: unknown[] }[] {
  const id = EVAL_USER_IDS[tier];
  return [
    {
      sql: `INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`,
      args: [id, `OpenPolsia evals (${tier})`, EVAL_USER_EMAILS[tier], now, now]
    },
    { sql: `INSERT OR IGNORE INTO user_billing (user_id) VALUES (?)`, args: [id] },
    ...(tier === "paid"
      ? [
          {
            sql: `INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, created_at, updated_at) VALUES (?1, 0, 'eval', 'eval card', ?2, ?2)
                  ON CONFLICT(user_id) DO UPDATE SET auto_on = 0, payment_method_id = excluded.payment_method_id, card_label = excluded.card_label, updated_at = excluded.updated_at`,
            args: [id, now]
          },
          {
            sql: `INSERT INTO monthly_topup (user_id, subscription_id, amount_cents, status, created_at, updated_at) VALUES (?1, NULL, 0, 'active', ?2, ?2)
                  ON CONFLICT(user_id) DO UPDATE SET subscription_id = NULL, amount_cents = 0, status = 'active', updated_at = excluded.updated_at`,
            args: [id, now]
          }
        ]
      : [])
  ];
}
