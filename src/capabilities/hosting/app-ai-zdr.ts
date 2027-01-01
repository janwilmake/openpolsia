// Models of other makers that offer zero data retention (ZDR), by Cloudflare's
// docs. We ask for it; that a maker then keeps nothing isn't ours to prove
// (research/ai-zdr.md). An EU company's
// calls to these go through the gateway whose own "zdr" setting is on
// (app-ai.ts gatewayFor; zdrProblem below). Other models go
// through the ordinary gateway, also in an EU company: its owner can block
// all AI outside the EU (platform/outside-eu.ts). Workers AI's models
// (@cf/...) aren't in it: by its docs Cloudflare stores nothing of a normal call to them.
//
// Kept by hand: only the models' pages say it ("Zero data retention | Yes",
// https://developers.cloudflare.com/ai/models/), not the documented API:
//   node scripts/ai-zdr-list.mjs    (what Cloudflare's docs say now, against this list)
// The ones without it, and the daily email about a model in neither list: app-ai-zdr-alert.ts
//
// In the Worker's second part (late.ts, asked by entry.ts through aiLate):
// only an EU company's call to another maker's model needs it. When that part
// doesn't load, the call fails and nothing is sent.

import { AiError } from "./app-ai";
import { gatewayConfig, type GatewayConfig } from "./app-ai-gateway";

/** As Cloudflare's model pages said on 30 Dec 2026, by maker */
const ZDR: Record<string, string> = {
  alibaba: "hh1-i2v hh1-t2v qwen3-max qwen3.5-397b-a17b wan-2.6-image wan-2.7-i2v",
  anthropic: "claude-haiku-4.5 claude-haiku-5.5 claude-opus-4.5 claude-opus-4.6 claude-opus-4.7 claude-opus-4.8 claude-opus-5 claude-opus-5.5 claude-sonnet-4.5 claude-sonnet-4.6 claude-sonnet-5 claude-sonnet-5.5 claude-sonnet-5.6",
  assemblyai: "universal-3-pro",
  "black-forest-labs": "flux-1.1-pro",
  bytedance: "seedream-5.5",
  deepseek: "deepseek-v4.1-flash-1214",
  "deepseek-ai": "deepseek-v4.1-flash-1017",
  fireworks: "ember-1",
  google: "gemini-2.5-flash gemini-2.5-flash-lite gemini-2.5-pro gemini-3-flash gemini-3.1-flash-lite gemini-3.1-flash-tts gemini-3.1-pro gemini-3.5-flash gemini-3.5-flash-lite gemini-3.6-flash gemini-3.7-flash gemini-3.8-flash gemini-4-argon gemini-4-carbon gemini-4-hydrogen gemini-4-neon gemini-decision-1 gemini-omni-1.2-flash lyria-3 lyria-3-pro lyria-3.5 lyria-4 nano-banana nano-banana-2 nano-banana-2-lite nano-banana-2.1 nano-banana-pro veo-3.1 veo-3.1-fast",
  inworld: "tts-1.5-max tts-1.5-mini tts-2",
  krea: "krea-2-large krea-2-medium krea-2-medium-turbo krea-3",
  meta: "muse-ember-1.0 muse-ember-1.1",
  minimax: "hailuo-2.3 hailuo-2.3-fast m2.7 m3 music-2.6 speech-2.8-hd speech-2.8-turbo",
  openai: "decisions gpt-4.1 gpt-4.1-mini gpt-4.1-nano gpt-4o gpt-4o-mini gpt-4o-transcribe gpt-5 gpt-5-mini gpt-5-nano gpt-5.1 gpt-5.4 gpt-5.4-mini gpt-5.4-nano gpt-5.4-pro gpt-5.5 gpt-5.5-pro gpt-5.6-luna gpt-5.6-sol gpt-5.6-terra gpt-6-astra gpt-6-luna gpt-6-sol gpt-6.1-sol gpt-6.1-terra gpt-6.2-astra gpt-6.2-sol gpt-6.3-astra gpt-image-1.5 gpt-image-2 gpt-image-2.5-flare gpt-image-2.5-sunburst o3 o3-mini o4-mini tts-1 tts-1-hd",
  particle: "particle-1",
  pixverse: "v5.6 v6",
  recraft: "recraftv3 recraftv4 recraftv4-1 recraftv4-1-pro recraftv4-1-pro-vector recraftv4-1-utility recraftv4-1-utility-pro recraftv4-1-utility-pro-vector recraftv4-1-utility-vector recraftv4-1-vector recraftv4-pro recraftv4-pro-vector recraftv4-vector",
  "reflection-ai": "beam-1.0-501b-a23b",
  typesafe: "jev jev-1.14.0",
  vidu: "q3-pro q3-turbo",
  xai: "grok-4.20-0309-non-reasoning grok-4.20-0309-reasoning grok-4.20-multi-agent-0309 grok-4.3 grok-4.5 grok-4.6 grok-4.7 grok-imagine-image grok-imagine-image-quality grok-imagine-video grok-imagine-video-1.5-preview grok-stt grok-tts grok-voice",
  "z-ai": "glm-5.3 glm-5.3-flash"
};

export const ZDR_MODELS: ReadonlySet<string> = new Set(Object.entries(ZDR).flatMap(([maker, names]) => names.split(" ").map((n) => `${maker}/${n}`)));

/** Why a call that must go without storage didn't: the gateway for it isn't
 *  there, is set wrong or can't be read */
export const zdrUnavailable = (id: string): string =>
  `This company keeps its data in the EU, so we ask for zero data retention in its calls to ${id}. We couldn't confirm that setting just now, so nothing was sent. Try again in a few minutes, or use a model of Cloudflare (its id starts with @cf/).`;

/** The gateway with zero data retention, or undefined: not in use. A blank
 *  secret isn't "not in use": somebody meant to set it, so gatewayId is ""
 *  and zdrProblem says so. */
export function zdrGatewayConfig(env: { AI_GATEWAY_ZDR_ID?: string; AI_GATEWAY_ACCOUNT_ID?: string; AI_GATEWAY_TOKEN?: string }): GatewayConfig | undefined {
  if (typeof env.AI_GATEWAY_ZDR_ID !== "string") return undefined;
  const cfg = gatewayConfig({ ...env, AI_GATEWAY_ID: "zdr" });
  return cfg && { ...cfg, gatewayId: env.AI_GATEWAY_ZDR_ID.trim(), zdr: true };
}

/** What the ZDR gateway's settings must say, each in so many words: one that
 *  is missing counts as wrong. (multiprovider_enabled: Claude at Google or
 *  AWS is another sub-processor. log_classification: Cloudflare reads logged
 *  prompts.) */
const WANTED: Record<string, (v: unknown) => boolean> = {
  zdr: (v) => v === true,
  authentication: (v) => v === true,
  cache_ttl: (v) => v === 0 || v === null,
  logpush: (v) => v === false,
  log_classification: (v) => v === false,
  otel: (v) => v === null || (Array.isArray(v) && !v.length),
  multiprovider_enabled: (v) => v === false
};

/** Which of a gateway's settings aren't as wanted, or null. */
export function keptBy(s: Record<string, unknown> | null | undefined): string | null {
  const wrong = Object.keys(WANTED).filter((k) => !WANTED[k](s?.[k]));
  return wrong.length ? `not as wanted: ${wrong.map((k) => `${k} ${s?.[k] === undefined ? "not said" : Array.isArray(s[k]) ? "set" : String(s[k])}`).join(", ")}` : null;
}

/** How long a worker goes by the settings it read; how long when they can't
 *  be read again (a hiccup of Cloudflare's API stops no calls, and only we
 *  change these settings); and how long by a refusal, so that calls that fail
 *  don't each read them, on the token the cost reads use too */
export const ZDR_SETTINGS_MS = 5 * 60_000;
export const ZDR_UNREAD_MS = 60 * 60_000;
export const ZDR_REFUSED_MS = 30_000;
/** A read gives up after this long */
const READ_MS = 5000;
/** Per gateway: why not (null: good), when last read and good (0: never), and
 *  when to read again */
const settings = new Map<string, { why: string | null; goodAt: number; next: number }>();
/** Per gateway: the read under way, for the calls that come meanwhile */
const reading = new Map<string, { since: number; done: Promise<string | null> }>();
/** Forget them (tests) */
export const forgetZdrSettings = () => (settings.clear(), reading.clear());

/** Why a call can't go to this gateway (for our logs), or null: its settings,
 *  read from Cloudflare (the token needs AI Gateway Read), are as wanted.
 *  Never read yet and not readable: a reason too. */
export async function zdrProblem(cfg: GatewayConfig, doFetch: typeof fetch, now = Date.now()): Promise<string | null> {
  if (!cfg.gatewayId) return "the secret AI_GATEWAY_ZDR_ID is blank";
  const key = `${cfg.accountId}/${cfg.gatewayId}`;
  const had = settings.get(key);
  if (had && had.next > now) return had.why;
  let r = reading.get(key);
  if (!r || now - r.since > READ_MS) {
    r = { since: now, done: readSettings(cfg, key, doFetch, now) };
    reading.set(key, r);
    const mine = r;
    const over = () => void (reading.get(key) === mine && reading.delete(key));
    r.done.then(over, over);
  }
  // Another request's read can stop with that request: never waited for longer
  // than a read takes, and then as any other read that failed
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string | null>((ok) => (timer = setTimeout(() => ok(unread(key, "no answer", now)), READ_MS + 500)));
  return Promise.race([r.done, late]).finally(() => clearTimeout(timer));
}

const keep = (key: string, why: string | null, goodAt: number, next: number) => (settings.set(key, { why, goodAt, next }), why);

/** The settings couldn't be read: the last good reading counts for an hour */
function unread(key: string, status: string, now: number): string | null {
  const goodAt = settings.get(key)?.goodAt ?? 0;
  if (goodAt && now - goodAt < ZDR_UNREAD_MS) {
    console.error(JSON.stringify({ ai_zdr_settings_unread: status }));
    return keep(key, null, goodAt, now + 60_000);
  }
  return keep(key, `its settings couldn't be read (${status})`, goodAt, now + ZDR_REFUSED_MS);
}

async function readSettings(cfg: GatewayConfig, key: string, doFetch: typeof fetch, now: number): Promise<string | null> {
  let status = "no answer";
  try {
    const res = await doFetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/ai-gateway/gateways/${encodeURIComponent(cfg.gatewayId)}`, { headers: { authorization: `Bearer ${cfg.token}` }, signal: AbortSignal.timeout(READ_MS) });
    status = String(res.status);
    if (res.ok || res.status === 404) {
      const why = res.ok ? keptBy(((await res.json()) as { result?: Record<string, unknown> })?.result) : "it isn't there";
      return why ? keep(key, why, 0, now + ZDR_REFUSED_MS) : keep(key, null, now, now + ZDR_SETTINGS_MS);
    }
  } catch {}
  return unread(key, status, now);
}

/** The gateway of a company's call to another maker's model: null: the
 *  ordinary one (the model doesn't offer zero data retention). region: "eu",
 *  or why it isn't known, which refuses too. Refused: AiError, nothing sent. */
export async function zdrGateway(cfg: GatewayConfig, id: string, region: string, doFetch: typeof fetch, now?: number): Promise<GatewayConfig | null> {
  if (!ZDR_MODELS.has(id)) return null;
  const why = region === "eu" ? await zdrProblem(cfg, doFetch, now) : `the company's region isn't known: ${region.slice(0, 100)}`;
  if (!why) return cfg;
  console.error(JSON.stringify({ ai_zdr_refused: why, model: id }));
  throw new AiError(zdrUnavailable(id), 503, "unavailable");
}

/** AiDeps.zdr of the deployed worker (entry.ts) */
export async function zdrFor(env: Parameters<typeof zdrGatewayConfig>[0], id: string, region: string): Promise<GatewayConfig | null> {
  const cfg = zdrGatewayConfig(env);
  return cfg ? zdrGateway(cfg, id, region, (...a) => fetch(...a)) : null;
}
