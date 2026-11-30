// Cost and revenue tracking. Recording must never break the request it
// measures, so every write swallows its own errors.

// USD per million tokens. Keep in sync with the model used in llm-operator.ts.
const MODEL_PRICES: Record<
  string,
  { input: number; output: number; cacheRead: number; cacheWrite: number }
> = {
  "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  // Prompts up to 100K tokens; longer prompts cost 5x.
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }
};

// Parallel API, USD per call. Estimates: calibrate against the Parallel
// usage page (Settings > Usage, "Show monetary values").
export const PARALLEL_PRICES = {
  parallel_search: 0.005,
  parallel_extract: 0.001
};

// Workers AI images, USD per image. Workers AI pricing
// (developers.cloudflare.com/workers-ai/platform/pricing) for flux-1-schnell:
// $0.0000528 per 512x512 tile + $0.0001056 per step. A 1024x1024 image at the
// default 4 steps is 4 tiles + 4 steps = about $0.00063; rounded up to $0.001
// to stay conservative (the free 10,000 neurons a day are ignored).
export const IMAGE_PRICES: Record<string, number> = {
  "@cf/black-forest-labs/flux-1-schnell": 0.001
};

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  inputTokenDetails?: {
    noCacheTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
}

/** Two usages added up (the finished steps of a run that failed later). */
export function addUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (!b) return a;
  if (!a) return b;
  const n = (x?: number, y?: number) => (x ?? 0) + (y ?? 0);
  const ad = a.inputTokenDetails ?? {};
  const bd = b.inputTokenDetails ?? {};
  return {
    inputTokens: n(a.inputTokens, b.inputTokens),
    outputTokens: n(a.outputTokens, b.outputTokens),
    inputTokenDetails: {
      noCacheTokens: ad.noCacheTokens === undefined && bd.noCacheTokens === undefined ? undefined : n(ad.noCacheTokens, bd.noCacheTokens),
      cacheReadTokens: n(ad.cacheReadTokens, bd.cacheReadTokens),
      cacheWriteTokens: n(ad.cacheWriteTokens, bd.cacheWriteTokens)
    }
  };
}

/** USD cost of one AI call's tokens (0 for a model without a price). */
export function aiCost(model: string, usage: TokenUsage | undefined) {
  const details = usage?.inputTokenDetails ?? {};
  const cacheRead = details.cacheReadTokens ?? 0;
  const cacheWrite = details.cacheWriteTokens ?? 0;
  const input = details.noCacheTokens ?? Math.max(0, (usage?.inputTokens ?? 0) - cacheRead - cacheWrite);
  const output = usage?.outputTokens ?? 0;
  const p = MODEL_PRICES[model];
  const cost = p ? (input * p.input + output * p.output + cacheRead * p.cacheRead + cacheWrite * p.cacheWrite) / 1_000_000 : 0;
  return { input, output, cacheRead, cacheWrite, cost };
}

/** One AI call. kind: the founder's chat or a task, or an admin run
 *  (admin_chat, admin_task: support and evals, never charged to the founder
 *  and kept out of the customers' numbers, see evals.ts). Returns the cost. */
export async function recordAiUsage(
  db: D1Database,
  companyId: string,
  kind: "chat" | "task" | "admin_chat" | "admin_task",
  model: string,
  usage: TokenUsage | undefined
): Promise<number> {
  try {
    if (!usage) return 0;
    const { input, output, cacheRead, cacheWrite, cost } = aiCost(model, usage);
    await db
      .prepare(
        `INSERT INTO usage_event (id, created_at, company_id, kind, model, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        crypto.randomUUID(),
        new Date().toISOString(),
        companyId,
        kind,
        model,
        input,
        cacheRead,
        cacheWrite,
        output,
        cost
      )
      .run();
    return cost;
  } catch (e) {
    console.error("recordAiUsage failed", e);
    return 0;
  }
}

/** opts.admin: a call during an admin run (support or evals): recorded as
 *  admin_<kind>, so it counts as admin cost, not the customer's. */
export async function recordParallelUsage(
  db: D1Database,
  companyId: string,
  kind: keyof typeof PARALLEL_PRICES,
  opts: { admin?: boolean } = {}
): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT INTO usage_event (id, created_at, company_id, kind, cost_usd) VALUES (?, ?, ?, ?, ?)`
      )
      .bind(crypto.randomUUID(), new Date().toISOString(), companyId, opts.admin ? `admin_${kind}` : kind, PARALLEL_PRICES[kind])
      .run();
  } catch (e) {
    console.error("recordParallelUsage failed", e);
  }
}

/** opts.admin: made during an admin run (recorded as admin_image). */
export async function recordImageUsage(db: D1Database, companyId: string, model: string, opts: { admin?: boolean } = {}): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT INTO usage_event (id, created_at, company_id, kind, model, cost_usd) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(crypto.randomUUID(), new Date().toISOString(), companyId, opts.admin ? "admin_image" : "image", model, IMAGE_PRICES[model] ?? 0.001)
      .run();
  } catch (e) {
    console.error("recordImageUsage failed", e);
  }
}

// Cloudflare Images transformations (image-transform.ts), USD per transform:
// 5,000 unique transformations a month are included, then $0.50 per 1,000.
// Recorded at $0.0005 each (the included ones ignored, to stay conservative).
export const IMAGE_TRANSFORM_PRICE = 0.0005;

export async function recordImageTransformUsage(db: D1Database, companyId: string, source: "bash" | "app"): Promise<void> {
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

// A failed AI call (task or chat). Recorded so the monitor can see when the
// AI stops working; costs nothing.
export async function recordFailure(
  db: D1Database,
  companyId: string,
  kind: "task_failed" | "chat_failed" | "app_failed",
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

// The final outcome of one task run (completed, or failed for good), so the
// admin can see how reliable each setup step is. Costs nothing.
export async function recordTaskEvent(
  db: D1Database,
  event: { companyId: string; title: string; setup: boolean; status: "completed" | "failed"; model: string }
): Promise<void> {
  try {
    await db
      .prepare(`INSERT INTO task_event (company_id, title, setup, status, model, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(event.companyId, event.title.slice(0, 200), event.setup ? 1 : 0, event.status, event.model, new Date().toISOString())
      .run();
  } catch (e) {
    console.error("recordTaskEvent failed", e);
  }
}
