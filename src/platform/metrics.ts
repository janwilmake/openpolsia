// Cost and revenue tracking. Recording must never break the request it
// measures, so every write swallows its own errors.

// Cloudflare Images transformations (image-transform.ts), USD per transform:
// 5,000 unique transformations a month are included, then $0.50 per 1,000.
// Recorded at $0.0005 each (the included ones ignored, to stay conservative).
export const IMAGE_TRANSFORM_PRICE = 0.0005;

export async function recordImageTransformUsage(db: D1Database, companyId: string, source: "app" | "upload"): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT INTO usage_event (id, created_at, company_id, kind, model, cost_usd) VALUES (?, ?, ?, 'image_transform', ?, ?)`
      )
      .bind(crypto.randomUUID(), new Date().toISOString(), companyId, source, IMAGE_TRANSFORM_PRICE)
      .run();
  } catch (e) {
    console.error("recordImageTransformUsage failed", e);
  }
}

export async function recordRevenue(
  db: D1Database,
  event: {
    id: string;
    createdAt: string;
    userId: string | null;
    stripeCustomerId: string | null;
    amountUsd: number;
    kind: "subscription" | "task_credits";
    billingReason?: string | null;
  }
): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT OR IGNORE INTO revenue_event (id, created_at, user_id, stripe_customer_id, amount_usd, kind, billing_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        event.id,
        event.createdAt,
        event.userId,
        event.stripeCustomerId,
        event.amountUsd,
        event.kind,
        event.billingReason ?? null
      )
      .run();
  } catch (e) {
    console.error("recordRevenue failed", e);
  }
}

// A failed app (apps.ts), recorded for the admin; costs nothing. (The
// company AI recorded task_failed and chat_failed here.)
export async function recordFailure(
  db: D1Database,
  companyId: string,
  kind: "app_failed",
  detail?: string
): Promise<void> {
  try {
    // The error text (short) goes in the model column so failures can be diagnosed
    await db
      .prepare(`INSERT INTO usage_event (id, created_at, company_id, kind, model, cost_usd) VALUES (?, ?, ?, ?, ?, 0)`)
      .bind(crypto.randomUUID(), new Date().toISOString(), companyId, kind, detail ? "error: " + detail.slice(0, 300) : null)
      .run();
  } catch (e) {
    console.error("recordFailure failed", e);
  }
}

