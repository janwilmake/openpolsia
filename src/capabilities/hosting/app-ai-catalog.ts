// The models env.AI of apps can call: Cloudflare's own catalog, never a
// list of ours (Jan, 16 Dec 2026). Read (app-ai-catalog-read.ts) once a day (worker.ts, the daily
// report's cron) and kept in D1 (ai_catalog, migration 0171); read on the
// spot when there is none yet. Two lists, with AI_GATEWAY_TOKEN:
// - Workers AI (GET /accounts/{id}/ai/models/search): the models Cloudflare
//   runs itself, each with its task and its price in USD per unit
//   ("per M input tokens", "per audio minute", "per 512 by 512 tile"). A
//   call is billed the neurons Cloudflare reports for it (app-ai.ts); one
//   that reports none at the catalog price. A model with neither can't be
//   billed: such a call is billed its hold, and after 3 of them from 2
//   companies in 24 hours the model is refused for a day (ai_unmetered).
// - AI Gateway (GET /accounts/{id}/ai/models): every maker's models that
//   Unified Billing pays for (OpenAI, Google, Anthropic, xAI, Black Forest
//   Labs, ...), with their modality and prices per unit ("Input tokens
//   (per 1M)", "Per image", "@720p (per second)"; app-ai-price.ts).
// Not offered: a model only with one's own key (byok_only), the licence
// exception below, and (app-ai.ts) makers without a DPA for a company
// that holds customer data.
//
// A refresh that reads far fewer priced models than the one before keeps
// the one before (a broken answer must not take models away). Without any
// (the first read failed): the few models of BUILT_IN, so env.AI keeps
// working.

import type { Env } from "../../platform/types";
import type { GatewayConfig } from "./app-ai-gateway";

/** What a call is, for what it holds before it runs (app-ai.ts AI_HOLD_USD)
 *  and what its answer is. speech: speech to text; audio: speech, sound or
 *  music made; other: embeddings, classification, detection. */
export type AiKind = "text" | "image" | "video" | "audio" | "speech" | "other";

export interface AiModelInfo {
  id: string;
  kind: AiKind;
  /** Run on Workers AI (the AI binding) or through AI Gateway */
  via: "workers-ai" | "gateway";
  /** Its maker: the id's first part ("openai/gpt-image-2": openai) */
  maker: string;
  /** Cloudflare's price, USD per unit as the catalog names it; none: unknown */
  price?: Record<string, number>;
  /** A Workers AI model without a price that reported no neurons either: refused */
  unmetered?: boolean;
}

/** Meta's Llama 3.2 and Llama 4 licences don't grant their multimodal models
 *  to a company with its principal place of business in the EU, and Wilmake
 *  B.V. (the Netherlands) runs the account: the one licence exception, on
 *  Workers AI (@cf/meta/...) and through the gateway (meta/..., any
 *  provider's meta-llama/...) alike. */
export const LICENCE_EXCLUDED = /(^|\/)meta(-llama)?\/llama-(3\.2-(11|90)b-vision|4-)/i;

/** Models Cloudflare took out of its catalog that live apps still name, and
 *  the catalog model that runs in their place, at its own price. deployApp
 *  says so when an app's code names one (aliasesIn). */
export const AI_ALIASES: Record<string, string> = {
  "@cf/meta/llama-3.1-8b-instruct-fp8": "@cf/mistralai/mistral-small-3.1-24b-instruct",
  "@cf/meta/llama-3.2-3b-instruct": "@cf/mistralai/mistral-small-3.1-24b-instruct"
};

/** The aliases an app's code names: "old → new" each. */
export function aliasesIn(code: string): string[] {
  return Object.entries(AI_ALIASES)
    .filter(([old]) => code.includes(old))
    .map(([old, now]) => `${old} → ${now}`);
}

/** What an app's AI asks of the Worker's second part (late.ts), set by
 *  entry.ts: an app's door doesn't carry it. refresh: the catalog read now
 *  (app-ai-catalog-read.ts); zdr: AiDeps.zdr (app-ai-zdr.ts). */
export const aiLate: {
  refresh?(env: CatalogEnv, doFetch: typeof fetch, now: number): Promise<AiModelInfo[]>;
  zdr?(env: Env, id: string, region: string): Promise<GatewayConfig | null>;
} = {};

export type CatalogEnv = Pick<Env, "DB" | "AI_GATEWAY_ID" | "AI_GATEWAY_ACCOUNT_ID" | "AI_GATEWAY_TOKEN">;

export async function storedCatalog(env: CatalogEnv): Promise<AiModelInfo[] | null> {
  try {
    const row = await env.DB.prepare("SELECT models FROM ai_catalog WHERE id = 1").first<{ models: string }>();
    return row ? (JSON.parse(row.models) as AiModelInfo[]) : null;
  } catch (e) {
    if (/no such table/i.test(String(e))) return null;
    throw e;
  }
}

/** Workers AI models with Cloudflare's prices of 16 Dec 2026: env.AI's
 *  catalog until the first read of the real one works. */
const wai = (id: string, kind: AiKind, price: Record<string, number>): AiModelInfo => ({ id, kind, via: "workers-ai", maker: id.split("/")[1], price });
export const BUILT_IN: AiModelInfo[] = [
  wai("@cf/mistralai/mistral-small-3.1-24b-instruct", "text", { "per M input tokens": 0.351, "per M output tokens": 0.555 }),
  wai("@cf/openai/gpt-oss-120b", "text", { "per M input tokens": 0.35, "per M output tokens": 0.75 }),
  wai("@cf/google/gemma-4-26b-a4b-it", "text", { "per M input tokens": 0.1, "per M output tokens": 0.3 }),
  wai("@cf/meta/llama-3.3-70b-instruct-fp8-fast", "text", { "per M input tokens": 0.293, "per M output tokens": 2.253 }),
  wai("@cf/baai/bge-m3", "other", { "per M input tokens": 0.0118 }),
  wai("@cf/baai/bge-base-en-v1.5", "other", { "per M input tokens": 0.0666 }),
  wai("@cf/openai/whisper-large-v3-turbo", "speech", { "per audio minute": 0.000513 }),
  wai("@cf/deepgram/nova-3", "speech", { "per audio minute": 0.0052 }),
  wai("@cf/deepgram/aura-2-en", "audio", { "per 1k characters": 0.03 }),
  wai("@cf/leonardo/lucid-origin", "image", { "per 512 by 512 tile": 0.007, "per step": 0.000132 })
];

/** How long a worker keeps the catalog it read; the built-in one, shorter */
const CACHE_MS = 10 * 60_000;
const BUILT_IN_MS = 60_000;
let cached: { models: Map<string, AiModelInfo>; until: number } | null = null;
/** Forget the copy (tests) */
export const forgetAiCatalog = () => void (cached = null);

/** The catalog: this worker's copy, else D1's, else read from Cloudflare
 *  now; when none can be had, the copy before or BUILT_IN (never no
 *  models). Models that reported no neurons are marked unmetered. */
export async function aiCatalog(env: CatalogEnv, now = Date.now(), doFetch: typeof fetch = fetch): Promise<Map<string, AiModelInfo>> {
  if (cached && cached.until > now) return cached.models;
  let list: AiModelInfo[] | null = null;
  let until = now + CACHE_MS;
  try {
    list = (await storedCatalog(env)) ?? (await aiLate.refresh!(env, doFetch, now));
  } catch (e) {
    console.error(JSON.stringify({ ai_catalog_unread: String((e as Error)?.message || e).slice(0, 200) }));
    if (cached) list = [...cached.models.values()];
    else list = BUILT_IN;
    until = now + BUILT_IN_MS;
  }
  const unmetered = await env.DB.prepare(UNMETERED_SQL)
    .bind(now - UNMETERED_MS)
    .all<{ model: string }>()
    .then((r) => new Set((r.results || []).map((x) => x.model)))
    .catch(() => new Set<string>());
  const models = new Map(list.map((m) => [m.id, unmetered.has(m.id) && !m.price ? { ...m, unmetered: true } : m]));
  cached = { models, until };
  return models;
}

/** Refused: a Workers AI model without a price whose answers reported no
 *  neurons 3 times from 2 companies in the last 24 hours (one app alone
 *  can't switch a model off for everyone, and none is off for longer than
 *  a day after its last such answer) */
const UNMETERED_MS = 24 * 3600_000;
const UNMETERED_SQL = "SELECT model FROM ai_unmetered WHERE at > ? GROUP BY model HAVING COUNT(*) >= 3 AND COUNT(DISTINCT company_id) >= 2";

/** A Workers AI model without a price answered without its neurons. */
export async function markUnmetered(db: D1Database, model: string, companyId: string, now = Date.now()): Promise<void> {
  console.error(JSON.stringify({ ai_model_unmetered: model, company: companyId }));
  try {
    await db.batch([
      db.prepare("DELETE FROM ai_unmetered WHERE at <= ?").bind(now - UNMETERED_MS),
      db.prepare("INSERT INTO ai_unmetered (model, company_id, at) VALUES (?, ?, ?)").bind(model, companyId, now)
    ]);
    const off = await db.prepare(UNMETERED_SQL.replace("WHERE", "WHERE model = ? AND")).bind(model, now - UNMETERED_MS).first();
    const m = cached?.models.get(model);
    if (off && m) cached!.models.set(model, { ...m, unmetered: true });
  } catch (e) {
    console.error("ai_unmetered not written", String(e).slice(0, 200));
  }
}
