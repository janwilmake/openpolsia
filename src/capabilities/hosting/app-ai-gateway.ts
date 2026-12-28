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
// Costs, plus Unified Billing's 5% on credits, in neurons ($0.011 per
// 1,000) so they share the company's daily AI limit and ai_neurons; the
// wallet adds its 10% (usage.ts):
// - a text call: the provider's own token counts at the catalog's prices
//   (app-ai-api.ts, app-ai-price.ts); the gateway's log only checks it
//   (gatewayCrossCheck: a mismatch goes to our logs);
// - any other call: the cost the gateway logs for it (USD, the provider's
//   price), read back by the call's cf-aig-log-id (gatewayCost: no
//   response header carries it); none in time: the catalog price for its
//   inputs (app-ai.ts).
// The log is kept without prompts or answers (NO_BODIES).
//
// A second gateway in the same account, AI_GATEWAY_ZDR_ID (off until that
// secret is set), has the setting "zdr" on: Cloudflare then uses only the
// makers' endpoints that keep nothing
// (https://developers.cloudflare.com/ai-gateway/features/unified-billing/#zero-data-retention-zdr).
// EU companies' calls to models that offer it go only there (app-ai.ts
// gatewayFor), after its settings were read (zdrProblem). A setting of the
// gateway, not of the call: Cloudflare says that catalog models, which these
// are, don't read the per-call header. Each entry in either log says which
// it was (metadata "zdr": "asked" or "no"). research/ai-zdr.md

import { AiError, NEURON_USD, failureText } from "./app-ai";

/** Unified Billing's fee: 5% on every credit purchase
 *  (https://developers.cloudflare.com/ai-gateway/features/unified-billing/). */
export const UNIFIED_BILLING_FEE = 0.05;

/** Where the gateway is (from the worker's env), or undefined: off. */
export interface GatewayConfig {
  gatewayId: string;
  accountId: string;
  token: string;
  /** The gateway with "zdr" on (AI_GATEWAY_ZDR_ID) */
  zdr?: true;
}

export function gatewayConfig(env: { AI_GATEWAY_ID?: string; AI_GATEWAY_ACCOUNT_ID?: string; AI_GATEWAY_TOKEN?: string }): GatewayConfig | undefined {
  const [gatewayId, accountId, token] = [env.AI_GATEWAY_ID, env.AI_GATEWAY_ACCOUNT_ID, env.AI_GATEWAY_TOKEN].map((v) => String(v || "").trim());
  return gatewayId && accountId && token ? { gatewayId, accountId, token } : undefined;
}

/** The gateway with zero data retention, or undefined: not in use. */
export function zdrGatewayConfig(env: { AI_GATEWAY_ZDR_ID?: string; AI_GATEWAY_ACCOUNT_ID?: string; AI_GATEWAY_TOKEN?: string }): GatewayConfig | undefined {
  const cfg = gatewayConfig({ ...env, AI_GATEWAY_ID: env.AI_GATEWAY_ZDR_ID });
  return cfg && { ...cfg, zdr: true };
}

/** What in a gateway's settings would let something be kept, or null. */
export function keptBy(s: Record<string, unknown> | null | undefined): string | null {
  if (!s || s.zdr !== true) return "zdr is off";
  if (s.cache_ttl) return "caching is on";
  if (s.logpush === true) return "logpush is on";
  if (Array.isArray(s.otel) && s.otel.length) return "traces are exported";
  // Another provider than the maker (Claude at Google or AWS) is another sub-processor
  if (s.multiprovider_enabled === true) return "multi-provider routing is on";
  return null;
}

/** How long a worker goes by the settings it read, and how long when they
 *  can't be read again: a hiccup of Cloudflare's API stops no calls, and only
 *  we change these settings */
export const ZDR_SETTINGS_MS = 5 * 60_000;
export const ZDR_UNREAD_MS = 60 * 60_000;
/** Per gateway: when its settings were last read and good, and when to read them again */
const settingsOk = new Map<string, { at: number; next: number }>();
/** Forget them (tests) */
export const forgetZdrSettings = () => settingsOk.clear();

/** Why a call can't go to this gateway without being kept (for our logs), or
 *  null: its settings, read from Cloudflare (the token needs AI Gateway
 *  Read), keep nothing. Never read yet and not readable: a reason too. */
export async function zdrProblem(cfg: GatewayConfig, doFetch: typeof fetch, now = Date.now()): Promise<string | null> {
  const key = `${cfg.accountId}/${cfg.gatewayId}`;
  const ok = settingsOk.get(key);
  if (ok && ok.next > now) return null;
  let status = "no answer";
  try {
    const res = await doFetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/ai-gateway/gateways/${encodeURIComponent(cfg.gatewayId)}`, { headers: { authorization: `Bearer ${cfg.token}` }, signal: AbortSignal.timeout(5000) });
    status = String(res.status);
    if (res.ok || res.status === 404) {
      const why = res.ok ? keptBy(((await res.json()) as { result?: Record<string, unknown> })?.result) : "it isn't there";
      if (why) settingsOk.delete(key);
      else settingsOk.set(key, { at: now, next: now + ZDR_SETTINGS_MS });
      return why;
    }
  } catch {}
  if (ok && now - ok.at < ZDR_UNREAD_MS) {
    console.error(JSON.stringify({ ai_zdr_settings_unread: status }));
    ok.next = now + 60_000;
    return null;
  }
  return `its settings couldn't be read (${status})`;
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
      "cf-aig-metadata": JSON.stringify({ ...metadata, zdr: cfg.zdr ? "asked" : "no" }),
      ...NO_BODIES,
      // Asked per call too: ignored for catalog models as documented, and right if that changes
      ...(cfg.zdr ? { "cf-aig-zdr": "true", "cf-aig-skip-cache": "true" } : {})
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

/** A call that ran (200) but whose answer can't be read: still billed
 *  (app-ai.ts tells the app it failed). A plain Error: app-ai.ts imports
 *  this module, so AiError isn't there yet when it loads. */
export class GatewayUnread extends Error {
  constructor(readonly logId: string | null) {
    super("the answer couldn't be read");
  }
}

/** A non-text model's call (POST /ai/run): its answer (the gateway's
 *  { result } unwrapped) and its log id, or AiError (GatewayUnread: it
 *  ran). */
export async function runGateway(cfg: GatewayConfig, doFetch: typeof fetch, model: string, input: object, metadata: { companyId: string; app: string }): Promise<{ out: unknown; logId: string | null }> {
  const res = await openGateway(cfg, doFetch, "run", { model, input }, metadata);
  const text = await res.text();
  if (!res.ok) {
    // 402: the gateway's credits are used up (code 2021): every app's calls fail until topped up
    if (res.status === 402) console.error(JSON.stringify({ ai_gateway_out_of_credits: true, model }));
    throw upstreamError(model, res.status, errorMessage(text));
  }
  const logId = res.headers.get("cf-aig-log-id");
  let out: any;
  try {
    out = JSON.parse(text);
  } catch {
    throw new GatewayUnread(logId);
  }
  return { out: out && typeof out === "object" && "result" in out ? out.result : out, logId };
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

/** How far our count of a text call may be from the gateway's log before
 *  our logs say so */
const MISMATCH = 0.1;

/** A text call billed by its tokens, checked against the gateway's own
 *  cost (after the answer, in waitUntil): a mismatch is logged, never
 *  billed. */
export async function gatewayCrossCheck(cfg: GatewayConfig, doFetch: typeof fetch, logId: string | null, billedNeurons: number, wait: (ms: number) => Promise<void>, who: { model: string; company: string }): Promise<void> {
  const theirs = await gatewayNeurons(cfg, doFetch, logId, wait);
  if (theirs === null) return;
  const gap = Math.abs(theirs - billedNeurons) / Math.max(theirs, billedNeurons, 1e-9);
  if (gap > MISMATCH && Math.abs(theirs - billedNeurons) * NEURON_USD > 0.0001) {
    console.warn(JSON.stringify({ ai_gateway_mismatch: Math.round(gap * 100), ours: Math.round(billedNeurons), gateway: Math.round(theirs), ...who }));
  }
}
