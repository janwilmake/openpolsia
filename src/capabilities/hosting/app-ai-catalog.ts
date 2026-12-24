// The models env.AI of apps can call: Cloudflare's own catalog, never a
// list of ours (Jan, 16 Dec 2026). Read once a day (worker.ts, the daily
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
import { gatewayConfig } from "./app-ai-gateway";
import { tokenPrices } from "./app-ai-price";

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

/** The kind, from the catalog's task (Workers AI) or modality (gateway). */
export function kindOf(task: string): AiKind {
  const t = task.toLowerCase();
  if (/classif|embedding|detection/.test(t)) return "other";
  if (/text.generation|image.to.text|translation/.test(t)) return "text";
  if (/video/.test(t)) return "video";
  if (/speech.recognition|speech.to.text/.test(t)) return "speech";
  if (/speech|music|audio|websocket/.test(t)) return "audio";
  if (/image/.test(t)) return "image";
  return "other";
}

const numbers = (o: unknown): Record<string, number> | undefined => {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(o && typeof o === "object" ? o : {})) if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
  return Object.keys(out).length ? out : undefined;
};

/** Workers AI's models/search answer. */
export function parseWorkersAi(results: unknown[]): AiModelInfo[] {
  const out: AiModelInfo[] = [];
  for (const m of results as any[]) {
    if (typeof m?.name !== "string" || !m.name.startsWith("@cf/")) continue;
    const price = (Array.isArray(m.properties) ? m.properties : []).find((p: any) => p?.property_id === "price")?.value;
    const units = numbers(Object.fromEntries((Array.isArray(price) ? price : []).filter((p: any) => p?.currency === "USD").map((p: any) => [p.unit, p.price])));
    out.push({ id: m.name, kind: kindOf(String(m.task?.name || "")), via: "workers-ai", maker: m.name.split("/")[1], ...(units ? { price: units } : {}) });
  }
  return out;
}

/** The gateway's ai/models answer: Unified Billing's models (not Workers
 *  AI's, listed apart, nor ones only with one's own key). */
export function parseGateway(results: unknown[]): AiModelInfo[] {
  const out: AiModelInfo[] = [];
  for (const m of results as any[]) {
    const id = m?.model_id;
    if (typeof id !== "string" || id.startsWith("@") || !id.includes("/")) continue;
    if (!(Array.isArray(m.model_providers) ? m.model_providers : []).some((p: any) => p && p.byok_only === false)) continue;
    const price = numbers(m.pricing);
    out.push({ id, kind: kindOf(String(m.modality || m.task || "")), via: "gateway", maker: id.split("/")[0], ...(price ? { price } : {}) });
  }
  return out;
}

/** All pages of a catalog list (100 a page, Cloudflare's most): as many
 *  as result_info says (total_pages, else total_count; models/search's
 *  total_count counts more than it lists, so an empty page ends it too). */
async function pages(doFetch: typeof fetch, url: string, token: string): Promise<unknown[]> {
  const all: unknown[] = [];
  let last = 30;
  for (let page = 1; page <= last; page++) {
    const res = await doFetch(`${url}${url.includes("?") ? "&" : "?"}per_page=100&page=${page}`, { headers: { authorization: `Bearer ${token}` } });
    const body = (await res.json().catch(() => null)) as { success?: boolean; result?: unknown[]; result_info?: { total_pages?: number; total_count?: number } } | null;
    if (!res.ok || !body?.success || !Array.isArray(body.result)) throw new Error(`${res.status}: the catalog wasn't read`);
    all.push(...body.result);
    const info = body.result_info;
    const total = Number(info?.total_pages) || Math.ceil(Number(info?.total_count) / 100) || 0;
    if (total) last = Math.min(30, total);
    if (!body.result.length || (!total && body.result.length < 100)) break;
  }
  return all;
}

/** Both lists read from Cloudflare now, or why not (nothing is kept then). */
export async function fetchAiCatalog(env: Pick<Env, "AI_GATEWAY_ID" | "AI_GATEWAY_ACCOUNT_ID" | "AI_GATEWAY_TOKEN">, doFetch: typeof fetch = fetch): Promise<AiModelInfo[]> {
  const cfg = gatewayConfig(env);
  if (!cfg) throw new Error("no AI_GATEWAY_ACCOUNT_ID and AI_GATEWAY_TOKEN");
  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/ai/models`;
  const [workers, gateway] = await Promise.all([pages(doFetch, `${base}/search`, cfg.token), pages(doFetch, base, cfg.token)]);
  const models = [...parseWorkersAi(workers), ...parseGateway(gateway)];
  if (!models.some((m) => m.via === "workers-ai")) throw new Error("the catalog came back empty");
  return models;
}

/** A refresh with fewer priced models than this share of the stored
 *  catalog's is taken for a broken answer */
export const CATALOG_MIN_SHARE = 0.7;
const priced = (ms: AiModelInfo[]) => ms.filter((m) => m.price && (m.kind !== "text" || tokenPrices(m.price, "most"))).length;

type CatalogEnv = Pick<Env, "DB" | "AI_GATEWAY_ID" | "AI_GATEWAY_ACCOUNT_ID" | "AI_GATEWAY_TOKEN">;

/** A read with far fewer priced models than the stored catalog: the stored
 *  one stays, and the daily cron (worker.ts) emails the admins this alert
 *  (not from here: an app's door loads this file, not the mail code). */
export class CatalogShrunk extends Error {
  readonly subject = "env.AI: Cloudflare's model catalog came back short";
  readonly html: string;
  constructor(found: number, stored: number) {
    super(`the catalog came back with ${found} priced models, the stored one has ${stored}: kept the stored one`);
    this.html = `<p>The daily read found ${found} priced models; the stored catalog has ${stored}. The stored one stays, so new models and prices wait until a read looks whole again. Check Cloudflare's /ai/models/search and /ai/models answers (app-ai-catalog.ts).</p>`;
  }
}

/** The daily cron: the catalog read and kept. When it fails, or reads far
 *  fewer priced models than the stored one, the stored one stays (the
 *  latter: CatalogShrunk, emailed to the admins: new models and prices wait). */
export async function refreshAiCatalog(env: CatalogEnv, doFetch: typeof fetch = fetch, now = Date.now()): Promise<AiModelInfo[]> {
  const models = await fetchAiCatalog(env, doFetch);
  const before = await storedCatalog(env).catch(() => null);
  if (before && priced(models) < CATALOG_MIN_SHARE * priced(before)) {
    console.error(JSON.stringify({ ai_catalog_shrunk: priced(models), before: priced(before) }));
    throw new CatalogShrunk(priced(models), priced(before));
  }
  await env.DB.prepare("INSERT OR REPLACE INTO ai_catalog (id, models, at) VALUES (1, ?, ?)").bind(JSON.stringify(models), now).run();
  cached = null;
  return models;
}

async function storedCatalog(env: CatalogEnv): Promise<AiModelInfo[] | null> {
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
    list = (await storedCatalog(env)) ?? (await refreshAiCatalog(env, doFetch, now));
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
