// The models of other makers for env.AI of apps (OpenAI, Google, Anthropic,
// xAI, Black Forest Labs, ... : app-ai-catalog.ts), through Cloudflare AI
// Gateway with Unified Billing: Cloudflare holds the provider keys and
// takes the cost from prepaid credits in the gateway's account.
//
// OFF until AI_GATEWAY_ID, AI_GATEWAY_ACCOUNT_ID and the secret
// AI_GATEWAY_TOKEN are set: the gateway's own Cloudflare account, apart
// from hosting, so a suspension over a provider's terms never touches it.
// Its REST API (https://developers.cloudflare.com/ai-gateway/usage/rest-api/):
// - POST /ai/v1/chat/completions and /ai/v1/messages: text models
//   (app-ai-api.ts, which speaks both formats);
// - POST /ai/run { model, input }: every other model (images, video,
//   speech, music), in the input its catalog page documents.
//
// Costs: the gateway logs each call with its cost (USD, the provider's own
// price, with nothing of ours), read back by the call's cf-aig-log-id
// (gatewayCost: no response header carries it). That cost plus Unified
// Billing's 5% on credits is what the call is billed, in neurons ($0.011
// per 1,000) so it shares the company's daily AI limit and ai_neurons; the
// wallet adds its 10% (usage.ts). The log is kept without prompts or
// answers (NO_BODIES).

import { AiError, NEURON_USD, failureText } from "./app-ai";

/** Unified Billing's fee: 5% on every credit purchase
 *  (https://developers.cloudflare.com/ai-gateway/features/unified-billing/). */
export const UNIFIED_BILLING_FEE = 0.05;

/** Where the gateway is (from the worker's env), or undefined: off. */
export interface GatewayConfig {
  gatewayId: string;
  accountId: string;
  token: string;
}

export function gatewayConfig(env: { AI_GATEWAY_ID?: string; AI_GATEWAY_ACCOUNT_ID?: string; AI_GATEWAY_TOKEN?: string }): GatewayConfig | undefined {
  const [gatewayId, accountId, token] = [env.AI_GATEWAY_ID, env.AI_GATEWAY_ACCOUNT_ID, env.AI_GATEWAY_TOKEN].map((v) => String(v || "").trim());
  return gatewayId && accountId && token ? { gatewayId, accountId, token } : undefined;
}

/** Keep AI Gateway's log to metadata, tokens and cost: no prompts or answers
 *  stored (https://developers.cloudflare.com/ai-gateway/observability/logging/). */
const NO_BODIES = { "cf-aig-collect-log-payload": "false" };

/** A call to the gateway, its answer unread. */
export function openGateway(cfg: GatewayConfig, doFetch: typeof fetch, path: "chat/completions" | "messages" | "run", body: object, metadata: { companyId: string; app: string }, signal?: AbortSignal): Promise<Response> {
  return doFetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/ai/${path === "run" ? "run" : `v1/${path}`}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${cfg.token}`,
      "content-type": "application/json",
      ...(path === "messages" ? { "anthropic-version": "2023-06-01" } : {}),
      "cf-aig-gateway-id": cfg.gatewayId,
      "cf-aig-metadata": JSON.stringify(metadata),
      ...NO_BODIES
    },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {})
  });
}

/** The provider refused or failed: what the app is told. Its own words only
 *  about the request itself (they name the field, or the model that
 *  replaces a retired one); about our account, ours. */
export function upstreamError(model: string, status: number, message: string): AiError {
  if ([400, 404, 410, 413, 422].includes(status)) return new AiError(`${model}: ${message.replace(/\s+/g, " ").slice(0, 500) || "the request was refused"}`, status === 410 ? 404 : status);
  if (status === 429) return new AiError("The model is busy: try again in a moment, or try another model.", 429, "rate_limited");
  if (status === 401 || status === 402 || status === 403) return new AiError("AI isn't available right now. Try again later.", 503, "unavailable");
  return new AiError(failureText(String(status || "")), 502, "model_failed");
}

/** A provider's error body: OpenAI's, Anthropic's or Cloudflare's. */
export function errorMessage(text: string): string {
  try {
    const o = JSON.parse(text);
    const e = o?.error ?? o?.errors?.[0];
    return String((e && typeof e === "object" ? e.message : e) ?? "");
  } catch {
    return "";
  }
}

/** A non-text model's call (POST /ai/run): its answer (the gateway's
 *  { result } unwrapped) and its log id, or AiError. */
export async function runGateway(cfg: GatewayConfig, doFetch: typeof fetch, model: string, input: object, metadata: { companyId: string; app: string }): Promise<{ out: unknown; logId: string | null }> {
  const res = await openGateway(cfg, doFetch, "run", { model, input }, metadata);
  const text = await res.text();
  if (!res.ok) {
    // 402: the gateway's credits are used up (code 2021): every app's calls fail until topped up
    if (res.status === 402) console.error(JSON.stringify({ ai_gateway_out_of_credits: true, model }));
    throw upstreamError(model, res.status, errorMessage(text));
  }
  let out: any;
  try {
    out = JSON.parse(text);
  } catch {
    throw new AiError("AI: the answer couldn't be read.", 502, "model_failed");
  }
  return { out: out && typeof out === "object" && "result" in out ? out.result : out, logId: res.headers.get("cf-aig-log-id") };
}

/** The gateway's own cost (USD, without the credit fee) of a log entry;
 *  null when it has none (yet); "no access" when the token may not read
 *  logs (401 or 403: the token needs AI Gateway Read). */
export async function gatewayCost(cfg: GatewayConfig, doFetch: typeof fetch, logId: string): Promise<number | null | "no access"> {
  const res = await doFetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/ai-gateway/gateways/${encodeURIComponent(cfg.gatewayId)}/logs/${encodeURIComponent(logId)}`,
    { headers: { authorization: `Bearer ${cfg.token}` } }
  );
  if (res.status === 401 || res.status === 403) return "no access";
  if (!res.ok) return null;
  const cost = ((await res.json()) as { result?: { cost?: unknown } })?.result?.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null;
}

/** Pauses before each read of the log: an entry takes seconds to get its
 *  cost, and the work after an answer has about 30 */
export const COST_WAITS_MS = [3000, 7000, 12000];

/** What a gateway call is billed, in neurons: its logged cost plus the
 *  credit fee; null when the log gave none in time (the caller bills the
 *  hold then, and says so in our logs). */
export async function gatewayNeurons(cfg: GatewayConfig, doFetch: typeof fetch, logId: string | null, wait: (ms: number) => Promise<void>): Promise<number | null> {
  if (!logId) return null;
  for (const ms of COST_WAITS_MS) {
    await wait(ms);
    const usd = await gatewayCost(cfg, doFetch, logId).catch(() => null);
    if (usd === "no access") break;
    if (usd !== null) return (usd * (1 + UNIFIED_BILLING_FEE)) / NEURON_USD;
  }
  return null;
}
