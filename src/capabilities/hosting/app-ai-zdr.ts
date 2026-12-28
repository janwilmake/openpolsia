// Models of other makers that keep nothing of what they are sent (zero data
// retention, ZDR), for the companies that keep their data in the EU
// (research/ai-zdr.md). An EU company's calls to other makers run only on
// these, and only through the gateway whose own "zdr" setting is on
// (app-ai-gateway.ts zdrProblem; app-ai.ts usableModel, the one door to a
// gateway call). Any other model is refused, naming one that can be used:
// never sent without it. Workers AI's models (@cf/...) aren't in it:
// Cloudflare keeps nothing of a normal call to them.
//
// Kept by hand: the catalog API isn't documented to tell it, only the
// models' pages are ("Zero data retention | Yes",
// https://developers.cloudflare.com/ai/models/). A model that isn't here is
// refused in an EU company, so a new one waits until it is added:
//   node scripts/ai-zdr-list.mjs    (what Cloudflare's docs say now, against this list)

import type { AiModelInfo } from "./app-ai-catalog";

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

/** May an EU company's call go to this model (as far as the model goes)? */
export const keepsNothing = (m: Pick<AiModelInfo, "id" | "via">): boolean => m.via === "workers-ai" || ZDR_MODELS.has(m.id);

/** The model to use instead: of the same kind, from the same maker with the
 *  name most like it (the newest of those), else one of Workers AI.
 *  `usable`: what the company may call otherwise. */
export function zdrInstead(m: AiModelInfo, usable: Iterable<AiModelInfo>): string | null {
  const like = (id: string) => {
    let n = 0;
    while (n < id.length && id[n] === m.id[n]) n++;
    return n;
  };
  const others = [...usable].filter((x) => x.kind === m.kind && x.id !== m.id && keepsNothing(x) && (x.via === "workers-ai" || x.maker === m.maker));
  const rank = (x: AiModelInfo) => (x.via === "gateway" ? 1000 + like(x.id) : 0);
  others.sort((a, b) => rank(b) - rank(a) || b.id.localeCompare(a.id, "en", { numeric: true }));
  return others[0]?.id ?? null;
}

const EU_WHY = "This company keeps its data in the EU, so it only uses AI models whose maker keeps nothing of what it is sent (zero data retention)";

export const zdrRefusal = (id: string, instead: string | null): string =>
  `${EU_WHY}, and ${id} doesn't offer that. Nothing was sent. ${instead ? `Use ${instead} instead` : "Use another model"} (env.AI.models() lists all it can use).`;

/** The gateway for these calls isn't there, or not as it must be */
export const ZDR_UNAVAILABLE = `${EU_WHY}. That couldn't be confirmed just now, so nothing was sent. Try again in a few minutes, or use a model of Cloudflare (its id starts with @cf/).`;
