// The catalog of app-ai-catalog.ts read from Cloudflare and kept in D1: by the
// daily cron (worker.ts), and by the first call when there is none yet. In the
// Worker's second part: every other call reads D1's copy.
import type { Env } from "../../platform/types";
import { forgetAiCatalog, storedCatalog, type AiKind, type AiModelInfo, type CatalogEnv } from "./app-ai-catalog";
import { gatewayConfig } from "./app-ai-gateway";
import { tokenPrices } from "./app-ai-price";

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

/** A read with far fewer priced models than the stored catalog: the stored
 *  one stays, and the daily cron (worker.ts) emails the admins this alert
 * */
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
  forgetAiCatalog();
  return models;
}
