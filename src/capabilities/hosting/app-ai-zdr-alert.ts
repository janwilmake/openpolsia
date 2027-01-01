// The daily check of EU companies' zero data retention (app-ai-zdr.ts), while
// it is in use: is its gateway set as wanted, and did somebody look at each
// model of another maker in the catalog? Else an email to the admins
// (worker.ts). Not in an app's door: only the cron needs it.
import { escapeHtml, type Env } from "../../platform/types";
import { aiCatalog, type AiModelInfo } from "./app-ai-catalog";
import { ZDR_MODELS, ZDR_REFUSED_MS, zdrGatewayConfig, zdrProblem } from "./app-ai-zdr";

/** Models whose page in Cloudflare's docs didn't offer it on 30 Dec 2026, by maker */
const NO_ZDR: Record<string, string> = {
  alibaba: "happywan happywan-prime hh1.1-i2v hh1.1-r2v hh1.1-t2v qwen-image-3.0-pro qwen3.7-max qwen3.7-plus qwen3.8-max wan-3.0 wan-3.0-prime",
  anthropic: "claude-fable-5 claude-fable-5.1 claude-fable-5.2 claude-opus-5.6",
  assemblyai: "universal-3.5-pro",
  "black-forest-labs": "flux-1-kontext-max flux-1-kontext-pro flux-2-flex flux-2-max flux-2-pro-preview flux-3-image-klein flux-3-video flux-3.1-image flux-fill-pro flux-video-upscale",
  bria: "ad-delayer rmbg-3.0",
  bytedance: "seedance-1-pro seedance-1-pro-fast seedance-1.5-pro seedance-2.0 seedance-2.0-fast seedance-2.0-mini seedance-2.5 seedance-2.6 seedream-4.0 seedream-4.5 seedream-5-lite seedream-5-pro",
  deepseek: "deepseek-v4-pro",
  elevenlabs: "eleven-flash-v2-5 eleven-multilingual-v2 eleven-text-to-sound-v3 eleven-turbo-v2-5 eleven-v3 music-v2 scribe-v3",
  google: "gemini-3.8-flash-lite-tts gemini-3.8-flash-tts gemini-decision-2 gemini-helium gemini-live-1 gemini-omni-1.1-flash gemini-omni-flash nano-banana-3",
  klingai: "kling-v2-6-motion-control kling-v3 kling-v3-image kling-v3-motion-control kling-v3-omni kling-v4 kling-v4-5-preview kling-v4-flash kling-v4-image",
  kwaivgi: "kling-v2.6",
  lightricks: "audio-to-video ltx-2-3-fast ltx-2-3-pro ltx-2-5-fast ltx-2-retake",
  meta: "muse-image-2.0 muse-spark-1.1 muse-spark-1.2 muse-spark-1.3 muse-spark-open muse-video-2.0 muse-wonder-1.0",
  minimax: "hailuo-02 h3 h3-highspeed h3-image h3-image-highspeed h3-lite h3-max m3.1-flash m4 speech-02-hd speech-02-turbo speech-2.6-hd speech-2.6-turbo",
  moonshotai: "kimi-k3 kimi-k3.1-pro kimi-k3.1-pro-highspeed",
  openai: "gpt-image-2.6-flare gpt-image-2.6-sunburst",
  pruna: "p-image p-image-edit p-image-edit-lora p-image-ideogram p-image-try-on p-image-upscale p-video p-video-animate p-video-avatar p-video-replace z-image-turbo",
  quiverai: "arrow-2 arrow-2-telos",
  recraft: "recraftv4-1-flash vectorize",
  "recraft-ai": "recraft-20b-svg recraft-creative-upscale recraft-crisp-upscale recraft-v3-svg",
  runwayml: "aleph-2 gen-4.5",
  thinkingmachines: "inkling inkling-256k",
  topaz: "gigapixel-high-fidelity-3 gigapixel-standard-2 proteus-4 starlight-fast-2 starlight-precise-2-6",
  veed: "fabric-1.0 fabric-1.0-fast",
  xai: "grok-imagine-image-2.0",
  xiaomi: "mimo-v2.6-pro"
};
const LOOKED_AT: ReadonlySet<string> = new Set([...ZDR_MODELS, ...Object.entries(NO_ZDR).flatMap(([maker, names]) => names.split(" ").map((n) => `${maker}/${n}`))]);

/** Models of other makers in neither list */
export const unclassified = (models: Iterable<AiModelInfo>): string[] => [...models].filter((m) => m.via === "gateway" && !LOOKED_AT.has(m.id)).map((m) => m.id);

/** kind and everyMs as alertOwner takes them (no kind: each day) */
export interface ZdrAlert {
  kind: string | null;
  everyMs?: number;
  subject: string;
  html: string;
}

/** The emails: none when all is well, or it isn't in use. The gateway: each
 *  day until it is right, asked three times first, so that a hiccup mails
 *  nobody. Models nobody looked at: once a week. */
export async function zdrAlerts(
  env: Parameters<typeof aiCatalog>[0] & Pick<Env, "AI_GATEWAY_ZDR_ID">,
  doFetch: typeof fetch = (...a) => fetch(...a),
  wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
): Promise<ZdrAlert[]> {
  const cfg = zdrGatewayConfig(env);
  if (!cfg) return [];
  const out: ZdrAlert[] = [];
  let at = Date.now();
  let why = await zdrProblem(cfg, doFetch, at);
  for (let again = 0; why && cfg.gatewayId && again < 2; again++) {
    // Past the time a refusal is remembered
    await wait(ZDR_REFUSED_MS + 1000);
    at += ZDR_REFUSED_MS + 1000;
    why = await zdrProblem(cfg, doFetch, at);
  }
  if (why)
    out.push({
      kind: null,
      subject: "EU companies' AI: the zero data retention gateway isn't right",
      html: `<p>The gateway: ${escapeHtml(why)}. EU companies' calls to models that offer zero data retention are refused until it is right. Put it right in Cloudflare. To stop using it, delete the secret AI_GATEWAY_ZDR_ID: a blank one doesn't turn it off.</p>`
    });
  const fresh = unclassified((await aiCatalog(env, Date.now(), doFetch)).values());
  if (fresh.length)
    out.push({
      kind: "ai-zdr-unlisted",
      // A little under a week: the cron doesn't run to the second
      everyMs: 6.5 * 24 * 3600_000,
      subject: `EU companies' AI: ${fresh.length} new model${fresh.length === 1 ? "" : "s"} to look at`,
      html: `<p>New models nobody looked at: ${fresh.slice(0, 50).map(escapeHtml).join(", ")}${fresh.length > 50 ? ` and ${fresh.length - 50} more` : ""}. EU companies' calls to them go without zero data retention. Run node scripts/ai-zdr-list.mjs and add each to a list: app-ai-zdr.ts if its page offers it, else app-ai-zdr-alert.ts.</p>`
    });
  return out;
}
