// Models of other makers that offer zero data retention (ZDR), by Cloudflare's
// docs. We ask for it; that a maker then keeps nothing isn't ours to prove
// (research/ai-zdr.md). An EU company's
// calls to these go through the gateway whose own "zdr" setting is on
// (app-ai.ts gatewayFor, app-ai-gateway.ts zdrProblem). Other models go
// through the ordinary gateway, also in an EU company: its owner can block
// all AI outside the EU (platform/outside-eu.ts). Workers AI's models
// (@cf/...) aren't in it: by its docs Cloudflare stores nothing of a normal call to them.
//
// Kept by hand: only the models' pages say it ("Zero data retention | Yes",
// https://developers.cloudflare.com/ai/models/), not the documented API:
//   node scripts/ai-zdr-list.mjs    (what Cloudflare's docs say now, against this list)
// The ones without it, and the daily email about a model in neither list: app-ai-zdr-alert.ts

/** As Cloudflare's model pages said on 28 Dec 2026, by maker */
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
  meta: "muse-ember-1.0 muse-ember-1.1 muse-image-2.0",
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
