// The models env.AI of apps can call: Cloudflare's own catalog, never a
// list of ours (Jan, 16 Dec 2026). Read once a day (worker.ts, the daily
// report's cron) and kept in D1 (ai_catalog, migration 0171); read on the
// spot when there is none yet. Two lists, with AI_GATEWAY_TOKEN:
// - Workers AI (GET /accounts/{id}/ai/models/search): the models Cloudflare
//   runs itself, each with its task and its price in USD per unit
//   ("per M input tokens", "per audio minute", "per 512 by 512 tile"). One
//   without a price there is refused ("no price known yet"). A call is
//   billed on the neurons Cloudflare reports for it (app-ai.ts), which
//   these prices are the published form of.
// - AI Gateway (GET /accounts/{id}/ai/models): every maker's models that
//   Unified Billing pays for (OpenAI, Google, Anthropic, xAI, Black Forest
//   Labs, ...), with their modality. Their prices there are labels per
//   model ("Per image", "@720p (per second)"), shown in env.AI.models(); a
//   call is billed on the cost the gateway logs for it (app-ai-gateway.ts).
// Not offered: a model only with one's own key (byok_only), the licence
// exception below, and (app-ai.ts) makers without a DPA for a company
// that holds customer data.

import type { Env } from "../../platform/types";
import { gatewayConfig } from "./app-ai-gateway";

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
}

/** Meta's Llama 3.2 and Llama 4 licences don't grant their multimodal models
 *  to a company with its principal place of business in the EU, and Wilmake
 *  B.V. (the Netherlands) runs the account: the one licence exception. */
export const LICENCE_EXCLUDED = /^@cf\/meta\/llama-(3\.2-(11|90)b-vision|4-)/;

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

/** All pages of a catalog list (100 a page, Cloudflare's most). */
async function pages(doFetch: typeof fetch, url: string, token: string): Promise<unknown[]> {
  const all: unknown[] = [];
  for (let page = 1; page <= 30; page++) {
    const res = await doFetch(`${url}${url.includes("?") ? "&" : "?"}per_page=100&page=${page}`, { headers: { authorization: `Bearer ${token}` } });
    const body = (await res.json().catch(() => null)) as { success?: boolean; result?: unknown[] } | null;
    if (!res.ok || !body?.success || !Array.isArray(body.result)) throw new Error(`${res.status}: the catalog wasn't read`);
    all.push(...body.result);
    if (body.result.length < 100) break;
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

/** The daily cron: the catalog read and kept (the one before stays when it fails). */
export async function refreshAiCatalog(env: Pick<Env, "DB" | "AI_GATEWAY_ID" | "AI_GATEWAY_ACCOUNT_ID" | "AI_GATEWAY_TOKEN">, doFetch: typeof fetch = fetch, now = Date.now()): Promise<AiModelInfo[]> {
  const models = await fetchAiCatalog(env, doFetch);
  await env.DB.prepare("INSERT OR REPLACE INTO ai_catalog (id, models, at) VALUES (1, ?, ?)").bind(JSON.stringify(models), now).run();
  cached = { models: new Map(models.map((m) => [m.id, m])), until: now + CACHE_MS };
  return models;
}

/** How long a worker keeps the catalog it read */
const CACHE_MS = 10 * 60_000;
let cached: { models: Map<string, AiModelInfo>; until: number } | null = null;
/** Forget the copy (tests) */
export const forgetAiCatalog = () => void (cached = null);

/** The catalog: this worker's copy, else D1's, else read from Cloudflare now. */
export async function aiCatalog(env: Pick<Env, "DB" | "AI_GATEWAY_ID" | "AI_GATEWAY_ACCOUNT_ID" | "AI_GATEWAY_TOKEN">, now = Date.now()): Promise<Map<string, AiModelInfo>> {
  if (cached && cached.until > now) return cached.models;
  let row: { models: string } | null = null;
  try {
    row = await env.DB.prepare("SELECT models FROM ai_catalog WHERE id = 1").first<{ models: string }>();
  } catch (e) {
    if (!/no such table/i.test(String(e))) throw e;
  }
  if (!row) return new Map((await refreshAiCatalog(env, fetch, now)).map((m) => [m.id, m]));
  const models = new Map((JSON.parse(row.models) as AiModelInfo[]).map((m) => [m.id, m]));
  cached = { models, until: now + CACHE_MS };
  return models;
}
