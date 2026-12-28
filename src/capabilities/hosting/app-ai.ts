// env.AI of a worker app: every model in Cloudflare's catalog, through
// OpenPolsia, so founders need no AI account or key (Jan, 16 Dec 2026). An
// app asks for it in openpolsia.json ("ai": true); it is an RPC stub of
// AppAI (from ctx.exports, see sandboxBindings in app-serve.ts) with props
// { companyId, app, env, tier } that the app can't see or change. The same
// call as Cloudflare's own binding, with the inputs each model's catalog
// page documents:
//
//   const out = await env.AI.run("@cf/mistralai/mistral-small-3.1-24b-instruct", { messages, max_tokens: 400 });
//                                         // { response, usage }
//   const img = await env.AI.run("openai/gpt-image-2", { prompt: "..." });
//                                         // { image: Uint8Array, contentType: "image/png" }
//   await env.AI.models();                // every model it can use, with Cloudflare's prices
//
// Which models: the catalog (app-ai-catalog.ts), read from Cloudflare once
// a day; Workers AI's run on the AI binding, other makers' through AI
// Gateway (app-ai-gateway.ts). Text models stream and take tools, and also
// answer the openai, @anthropic-ai/sdk and ai-sdk libraries (app-ai-api.ts,
// which runs every gateway text call and every stream). Refused, with our
// words: a model not in the catalog (old ids Cloudflare dropped run on
// AI_ALIASES), a model we can't bill (no price, and no neurons reported),
// the licence exception (LICENCE_EXCLUDED), and, for a company that holds
// customer data, a maker without a DPA with us (aiDpaCheck), and in an EU
// company every model until the founder's yes (outside-eu.ts: Workers AI's
// run worldwide too; asked by the company's object with the hold below,
// CompanyApps.aiHold, reserveAi). An EU company's calls to other makers go
// through a gateway of their own that asks for zero data retention, and only
// to models that offer it (usableModel, app-ai-zdr.ts).
//
// Before a call, the most it can cost is taken from the company's daily AI
// allowance (AI_DAILY_NEURONS, D1 daily_cap) and held in its monthly budget
// (CompanyApps.aiHold), so many calls at once can't run past either: a text
// call's whole prompt and max_tokens (capped: checkWorkersText,
// app-ai-wire.ts checkChat) at the catalog's dearest token price; another
// kind's catalog price for its inputs (app-ai-price.ts mostUsd); where a
// Workers AI model's price doesn't say, AI_HOLD_USD (a gateway model whose
// price we can't read is refused: modelRefusal). After it, it is billed what it cost, in
// neurons ($0.011 per 1,000; usage.ts ai_neurons, where the wallet adds its
// 10%): Workers AI's neurons for the call (usage.neurons, or the
// cf-ai-neurons header), else its tokens or inputs at the catalog price; a
// gateway text call's token counts at the catalog price, any other gateway
// call the cost its log gives (else its catalog price), both plus Unified
// Billing's 5%. What the hold didn't use is given back; more than it is
// added to the day's count, which the next call then sees. Billed the hold
// only when nothing tells the cost (app_ai_cost_unknown in our logs).
//
// Vectorize (an index per app for "chat with your documents") isn't here
// yet: an app keeps its embeddings in its own SQLite database (class App)
// and compares them in code (skills/start-my-business/ai-in-apps.md).

import { PROCESSORS, dpaRefusal, requireDpa, type SubprocessorId, AI_MAKERS_FROM } from "../../platform/subprocessors";
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import type { AppEnv, Tier } from "./app-serve";
import { addDailyAmount, capDay, freeKey, reserveDailyAmount, releaseDailyAmount } from "../../platform/caps";
import { usageBuffer, companySink } from "../../platform/usage";
import { AI_ALIASES, LICENCE_EXCLUDED, aiCatalog, markUnmetered, type AiKind, type AiModelInfo } from "./app-ai-catalog";
import { GatewayUnread, UNIFIED_BILLING_FEE, gatewayConfig, gatewayNeurons, runGateway, zdrGatewayConfig, zdrProblem, type GatewayConfig } from "./app-ai-gateway";
import { ZDR_UNAVAILABLE, keepsNothing, zdrInstead, zdrRefusal } from "./app-ai-zdr";
import { runWireInputs } from "./app-ai-api";
import { mostUsd, tokenPrices, tokensUsd } from "./app-ai-price";
import { UsageMeter } from "./app-ai-wire";
import { companyDo, companyRegion, type CompanyRegion } from "../../platform/company-region";
import { regionEnv } from "../../platform/region-files";

/** USD per neuron (Workers AI: $0.011 per 1,000 neurons). */
export const NEURON_USD = 0.011 / 1000;

/** Neurons per company and UTC day, all its apps and environments together
 *  (free: 10,000, Cloudflare's own free daily amount, about $0.11; paid:
 *  200,000, about $2.20). The monthly budget (usage.ts) still applies. */
export const AI_DAILY_NEURONS: Record<Tier, number> = { free: 10_000, paid: 200_000 };

/** What a Workers AI call holds of the day and the budget until its cost
 *  is known, by kind (USD), where the catalog's price doesn't tell the most
 *  it can cost (app-ai-price.ts). Video is refused (modelRefusal). */
export const AI_HOLD_USD: Record<AiKind, number> = { text: 0.01, other: 0.001, speech: 0.01, audio: 0.02, image: 0.25, video: 5 };

/** Output tokens of a text call on Workers AI: when it names none, and the
 *  most it may ask (the libraries' calls too, app-ai-api.ts). */
export const AI_DEFAULT_MAX_TOKENS = 2048;
export const AI_MAX_TOKENS = 4096;
/** The input of one text call through app-ai-api.ts on Workers AI (its
 *  JSON, images not counted). */
export const AI_MAX_INPUT_CHARS = 100_000;
/** Images per text call, the size of each (decoded), and the tokens one
 *  image is taken at in the usage an answer without counts reports. */
export const AI_MAX_IMAGES = 4;
export const AI_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const AI_IMAGE_TOKENS = 3200;
/** Tokens a model's own instructions add to a prompt with tools, at most */
export const AI_TOOL_PROMPT_TOKENS = 500;
/** An image the gateway answers as a link: read at most this much */
const AI_MAX_IMAGE_ANSWER_BYTES = 32 * 1024 * 1024;
/** UTF-8 bytes per token, where the model gives no count. */
export const BYTES_PER_TOKEN = 3;

/** Estimated tokens of a text: its UTF-8 bytes / BYTES_PER_TOKEN. */
export function estimateTokens(text: string): number {
  return Math.ceil(new TextEncoder().encode(text).length / BYTES_PER_TOKEN);
}

/** Why the app can't make this call (our words), thrown to the app; the
 *  status and code are for the HTTP formats (app-ai-api.ts). */
export class AiError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = "invalid_request"
  ) {
    super(message);
  }
}

/** Read a stream, a Blob or a Response into bytes, at most `cap` (null: too big). */
export async function readAll(v: unknown, cap: number): Promise<Uint8Array | null> {
  if (v && typeof (v as Blob).arrayBuffer === "function" && typeof (v as ReadableStream).getReader !== "function") {
    const size = Number((v as Blob).size);
    if (Number.isFinite(size) && size > cap) return null;
    const b = new Uint8Array(await (v as Blob).arrayBuffer());
    return b.length > cap ? null : b;
  }
  const reader = (v as ReadableStream<Uint8Array>).getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);
    n += chunk.length;
    if (n > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(chunk);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------- which models ----------

/** The makers of models through the gateway that have a sub-processor of
 *  their own (subprocessors.ts); every other maker is "ai-makers". */
const MAKER_PROCESSOR: Record<string, SubprocessorId> = { anthropic: "anthropic", openai: "openai", google: "google-ai" };

/** Who gets what an app sends to this model (subprocessors.ts); null: a
 *  model Cloudflare runs on Workers AI (its own, and partners' such as
 *  Deepgram's: Cloudflare's DPA). */
export function aiProcessor(m: Pick<AiModelInfo, "via" | "maker">): SubprocessorId | null {
  return m.via === "workers-ai" ? null : MAKER_PROCESSOR[m.maker] ?? "ai-makers";
}

/** Inputs of every kind, to see whether a model's price can be read at all */
const PRICE_PROBE = { prompt: "x", text: "x", audio: "AAAA" };
const noPrice = (id: string, why: string) => `No price known for ${id} yet: ${why}, so it can't be billed. Use another model (env.AI.models() lists them with prices).`;

/** Why no app may call this model now (our words), or null. A Workers AI
 *  model without a price runs as long as it reports its neurons. */
export function modelRefusal(m: AiModelInfo, gateway: boolean, now = Date.now()): string | null {
  if (LICENCE_EXCLUDED.test(m.id)) return `Meta's licence doesn't grant ${m.id} to companies in the EU, and our AI runs on a Dutch company's account: use another model (env.AI.models() lists them).`;
  // One video (veo: $0.60 a second) costs more than a paid company's day
  if (m.kind === "video") return `Video isn't available yet: one video costs more than a company's daily AI limit. It comes later; use an image model meanwhile (env.AI.models() lists them).`;
  if (m.via === "workers-ai") return m.price || !m.unmetered ? null : noPrice(m.id, "Cloudflare's catalog gives none and the model doesn't report its cost");
  if (m.kind === "text" ? !tokenPrices(m.price, "most") : mostUsd(m, PRICE_PROBE, 1) === null) return noPrice(m.id, "Cloudflare's catalog gives no price for it that we can read");
  if (!gateway) return `${m.id} isn't available right now: models of other makers than Cloudflare need the AI Gateway, which is off.`;
  if (aiProcessor(m) === "ai-makers" && !(AI_MAKERS_FROM && Date.parse(AI_MAKERS_FROM) <= now)) {
    return `${m.maker}'s models aren't available yet: customers are told about a new kind of AI maker first. Models of Cloudflare (@cf/...), ${dpaMakers()} are.`;
  }
  return null;
}

const dpaMakers = () =>
  Object.entries(MAKER_PROCESSOR)
    .filter(([, id]) => PROCESSORS[id].dpa)
    .map(([maker]) => `${maker}/...`)
    .join(", ");

/** A company that holds customer data: a model whose maker has no DPA with
 *  us is refused (subprocessors.ts requireDpa), saying which are allowed. */
export async function aiDpaCheck(deps: Pick<AiDeps, "db">, companyId: string, m: Pick<AiModelInfo, "via" | "maker">): Promise<void> {
  const who = aiProcessor(m);
  const no = who && deps.db ? await requireDpa(deps.db, companyId, who) : null;
  if (!no) return;
  if (no !== dpaRefusal(who!)) throw new AiError(no, 503, "unavailable");
  throw new AiError(`This company holds customer data, so its apps only use AI models whose maker has a DPA with us; ${m.maker} has none yet. Allowed: Cloudflare's models (@cf/...) and ${dpaMakers()}. An admin can change this in the company's settings.`, 403, "dpa_required");
}

/** A model through AI Gateway (Claude, GPT, Gemini and the other makers')
 *  without a saved card: each free company would get them for free, and an
 *  account can make many (review of #704). Workers AI's own (@cf/) stay. */
export const freeGatewayRefusal = (id: string) =>
  `${id.slice(0, 80)} runs through AI Gateway (Claude, GPT, Gemini and the other makers' models): that needs a saved card with a monthly top-up or auto-recharge. Without one, use a Workers AI model (its id starts with @cf/).`;

/** A model a company may call now, with the gateway its call goes through
 *  (via "gateway"). Only usableModel makes one, so no gateway call goes
 *  around its checks. */
export type UsableModel = AiModelInfo & { gateway?: GatewayConfig };

/** In the EU (deps.region)? Not known: refused, never taken for "no". */
async function inEu(deps: Pick<AiDeps, "region">): Promise<boolean> {
  try {
    return !!(await deps.region());
  } catch (e) {
    console.error(JSON.stringify({ app_ai_region_unread: String(e).slice(0, 200) }));
    throw new AiError("This company's settings couldn't be read just now, so nothing was sent. Try again in a minute.", 503, "unavailable");
  }
}

/** The gateway of a call to another maker's model. An EU company: the one
 *  with zero data retention, for a model that offers it; else refused. */
async function gatewayFor(deps: AiDeps, m: AiModelInfo, catalog: Map<string, AiModelInfo>): Promise<GatewayConfig> {
  if (!(await inEu(deps))) return deps.gateway!;
  if (!keepsNothing(m)) throw new AiError(zdrRefusal(m.id, zdrInstead(m, [...catalog.values()].filter((x) => !modelRefusal(x, true, deps.now?.())))), 403, "zdr_required");
  const why = deps.zdrGateway ? await zdrProblem(deps.zdrGateway, deps.fetch || ((...a) => fetch(...a)), deps.now?.()) : "AI_GATEWAY_ZDR_ID isn't set";
  if (!why) return deps.zdrGateway!;
  console.error(JSON.stringify({ ai_zdr_gateway_refused: why, model: m.id }));
  throw new AiError(ZDR_UNAVAILABLE, 503, "unavailable");
}

/** The model, if this company's app may call it now; else AiError. An id
 *  Cloudflare dropped runs on its alias (AI_ALIASES). tier: the company's
 *  (without a saved card: Workers AI's models only). */
export async function usableModel(deps: AiDeps, companyId: string, model: string, tier: Tier = "paid"): Promise<UsableModel> {
  const catalog = await deps.catalog();
  const m = catalog.get(model) ?? (Object.prototype.hasOwnProperty.call(AI_ALIASES, model) ? catalog.get(AI_ALIASES[model]) : undefined);
  if (!m) throw new AiError(`The model "${model.slice(0, 80)}" isn't in Cloudflare's catalog. env.AI.models() lists every model there is, with prices.`, 404, "model_not_found");
  const no = modelRefusal(m, !!deps.gateway, deps.now?.());
  if (no) throw new AiError(no, 404, "model_not_found");
  if (tier !== "paid" && m.via === "gateway") throw new AiError(freeGatewayRefusal(m.id), 402, "card_needed");
  await aiDpaCheck(deps, companyId, m);
  return m.via === "gateway" ? { ...m, gateway: await gatewayFor(deps, m, catalog) } : m;
}

/** The catalog's models this app can call now (an EU company: of other
 *  makers only the ones that keep nothing). */
export async function modelsHere(deps: AiDeps): Promise<AiModelInfo[]> {
  const all = [...(await deps.catalog()).values()].filter((m) => !modelRefusal(m, !!deps.gateway, deps.now?.()));
  if (!all.some((m) => m.via === "gateway") || !(await inEu(deps))) return all;
  return all.filter((m) => m.via === "workers-ai" || (!!deps.zdrGateway && keepsNothing(m)));
}

/** The models apps can use with what they cost (env.AI.models()):
 *  Cloudflare's prices, USD per unit, before the wallet's 10%. */
export async function aiModelList(deps: AiDeps): Promise<{ id: string; kind: AiKind; price?: Record<string, number> }[]> {
  return (await modelsHere(deps)).map((m) => ({ id: m.id, kind: m.kind, ...(m.price ? { price: m.price } : {}) }));
}

// ---------- the day and the budget ----------

export interface AiDeps {
  /** Workers AI (Env.AI) */
  ai: { run(model: string, inputs: Record<string, unknown>, options?: object): Promise<unknown> } | undefined;
  db: D1Database;
  /** The catalog (app-ai-catalog.ts) */
  catalog(): Promise<Map<string, AiModelInfo>>;
  /** Neurons used, for the monthly budget, where there is no budget to hold in */
  meter(neurons: number): void;
  /** A call in the company's budget before it runs: its hold there
   *  (CompanyApps.aiHold), so calls at once can't pass the budget together,
   *  then settled on what it cost. Without it: meter */
  budget?: AiBudget;
  /** The clock (tests) */
  now?: () => number;
  /** AI Gateway (app-ai-gateway.ts); off when unset */
  gateway?: GatewayConfig;
  /** The gateway with zero data retention: the only one for an EU company */
  zdrGateway?: GatewayConfig;
  /** Where the company's data is (company-region.ts); throws when it can't be known */
  region(): Promise<CompanyRegion | null>;
  /** fetch, for the gateway's REST API (tests) */
  fetch?: typeof fetch;
  /** Work after the answer (the gateway's cost) */
  waitUntil?: (p: Promise<unknown>) => void;
  /** A pause before reading the gateway's log (tests: none) */
  wait?: (ms: number) => Promise<void>;
  /** A Workers AI model without a price answered without its neurons (app-ai-catalog.ts markUnmetered) */
  unmetered?(model: string, companyId: string): Promise<void>;
}

export interface AiBudget {
  /** null: held; else why not (our words) */
  hold(id: string, neurons: number): Promise<string | null>;
  settle(id: string, neurons: number): Promise<void>;
}

/** What a running call holds of the company's day and budget. */
export interface AiReservation {
  /** What it holds (neurons) */
  most: number;
  /** It cost this (null: unknown, billed `most`) */
  settle(neurons: number | null): Promise<void>;
  /** It didn't run */
  release(): Promise<void>;
}

/** The most a call can cost, in neurons: the catalog's price for it (USD,
 *  null: it doesn't say, AI_HOLD_USD by kind), with the gateway's fee. */
export function holdNeurons(m: Pick<AiModelInfo, "via" | "kind">, usd: number | null): number {
  return Math.ceil(((usd ?? AI_HOLD_USD[m.kind]) * (m.via === "gateway" ? 1 + UNIFIED_BILLING_FEE : 1)) / NEURON_USD);
}

/** Hold the most a call can cost (neurons) in the company's day and budget, or throw why not. */
export async function reserveAi(deps: AiDeps, caller: { companyId: string; tier: Tier; app?: string }, most: number, model = ""): Promise<AiReservation> {
  const free = caller.tier !== "paid";
  const limit = AI_DAILY_NEURONS[free ? "free" : "paid"];
  // Without a saved card: one allowance per owner account, however many
  // companies it has (review of #704)
  const key = free ? await freeKey(deps.db, "app_ai", caller.companyId) : `app_ai:${caller.companyId}`;
  const whose = free ? "the free" : "this company's";
  // The day of the reservation: a call across midnight settles on it
  const day = capDay(deps.now?.());
  const reserved = Math.max(1, Math.ceil(most));
  const usd = (n: number) => `$${(n * NEURON_USD).toFixed(2)}`;
  if (reserved > limit) throw new AiError(`This call could cost up to ${reserved.toLocaleString("en-US")} neurons (about ${usd(reserved)}), more than ${whose} daily AI limit of ${limit.toLocaleString("en-US")} (${usd(limit)}): send less, ask for less (max_tokens, fewer or smaller images), or use a cheaper model.`, 402, "daily_limit");
  if (!(await reserveDailyAmount(deps.db, key, reserved, limit, day))) {
    throw new AiError(`${free ? "The free" : "The company's"} daily AI limit (${limit.toLocaleString("en-US")} neurons, about ${usd(limit)}) is reached. It resets at 00:00 UTC.`, 429, "daily_limit");
  }
  const budget = deps.budget;
  const id = crypto.randomUUID();
  if (budget) {
    let no: string | null;
    try {
      no = await budget.hold(id, reserved);
    } catch (e) {
      console.error(JSON.stringify({ app_ai_hold_failed: String(e).slice(0, 200), company: caller.companyId, app: caller.app }));
      // It may be held after all: settled on nothing
      await budget.settle(id, 0).catch(() => {});
      await releaseDailyAmount(deps.db, key, reserved, day);
      throw new AiError("AI isn't available right now. Try again in a moment.", 503, "unavailable");
    }
    if (no) {
      await releaseDailyAmount(deps.db, key, reserved, day);
      // An EU company without the founder's yes (CompanyApps.aiHold asks
      // outside-eu.ts; its refusal has the founder's link), else the budget.
      // The check is in the company's object, so this door doesn't carry it
      const eu = no.includes("/outside-eu/");
      throw new AiError(no, eu ? 403 : 402, eu ? "outside_eu" : "budget");
    }
  }
  return {
    most: reserved,
    // The day's count on what it cost: the rest back, or the difference
    // added, past the limit if need be, so the day's count never runs
    // behind what was used
    settle: async (cost) => {
      if (cost === null) console.warn(JSON.stringify({ app_ai_cost_unknown: reserved, model, company: caller.companyId, app: caller.app }));
      const neurons = cost ?? reserved;
      // The budget first: it is the money
      if (budget) await budget.settle(id, neurons);
      else deps.meter(neurons);
      const diff = Math.ceil(neurons) - reserved;
      if (diff < 0) await releaseDailyAmount(deps.db, key, -diff, day);
      else if (diff > 0) await addDailyAmount(deps.db, key, diff, day);
    },
    release: async () => {
      if (budget) await budget.settle(id, 0);
      await releaseDailyAmount(deps.db, key, reserved, day);
    }
  };
}

// ---------- running ----------

/** The neurons Cloudflare reports for a Workers AI call: in the answer
 *  (usage.neurons; embeddings' meta.neurons) or its cf-ai-neurons header
 *  (two decimals); null when neither (some models that answer bytes). */
export function reportedNeurons(out: unknown, header: string | null = null): number | null {
  const o = (out && typeof out === "object" ? out : {}) as any;
  for (const v of [o.usage?.neurons, o.meta?.neurons, header === null || header === "" ? NaN : Number(header)]) if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  return null;
}

/** Workers AI's error codes as HTTP statuses: 5004 to 5007 and 8007 are
 *  about the input, 3040 and 3036 are no capacity. */
export function workersAiError(model: string, e: unknown): AiError {
  const msg = String((e as Error)?.message || e);
  const code = Number(/^\s*(?:AiError:\s*)?(\d{3,5})\b/.exec(msg)?.[1] || 0);
  if ([5004, 5005, 5006, 5007, 8007].includes(code)) return new AiError(`${model}: ${msg.replace(/^\s*(AiError:\s*)?\d+:\s*/, "").replace(/\s+/g, " ").slice(0, 500)}`);
  if (code === 3040 || code === 3036) return new AiError("The model is busy: try again in a moment, or try another model.", 429, "rate_limited");
  return new AiError(failureText(msg), 502, "model_failed");
}

/** A Workers AI call with its raw answer, for the neurons in its header.
 *  `stream`: the answer's body unread. Throws Workers AI's error ("5006:
 *  ..."); `unread`: it ran, but its JSON can't be read (its header's
 *  neurons, if any). */
export async function runWorkersAi(ai: NonNullable<AiDeps["ai"]>, model: string, inputs: Record<string, unknown>, stream = false): Promise<{ out: unknown; neurons: number | null; body?: ReadableStream<Uint8Array>; unread?: boolean }> {
  const res = await ai.run(model, inputs, { returnRawResponse: true });
  if (!(res instanceof Response)) return res instanceof ReadableStream ? { out: null, neurons: null, body: res } : { out: res, neurons: reportedNeurons(res) };
  const type = res.headers.get("content-type") || "";
  const header = res.headers.get("cf-ai-neurons");
  if (!res.ok) {
    const e = (await res.json().catch(() => ({}))) as { internalCode?: number; message?: string };
    throw new Error(`${e.internalCode ?? res.status}: ${String(e.message || "").replace(/^AiError:\s*/, "")}`);
  }
  if (stream && res.body && !/json/i.test(type)) return { out: null, neurons: reportedNeurons(null, header), body: res.body };
  if (!/json/i.test(type)) return { out: new Bytes(new Uint8Array(await res.arrayBuffer()), type.split(";")[0]), neurons: reportedNeurons(null, header) };
  const text = await res.text();
  try {
    const out: unknown = JSON.parse(text);
    return { out, neurons: reportedNeurons(out, header) };
  } catch {
    return { out: null, neurons: reportedNeurons(null, header), unread: true };
  }
}

/** A Workers AI text call's inputs, capped as every text call is: the
 *  input (AI_MAX_INPUT_CHARS, images apart: AI_MAX_IMAGES of
 *  AI_MAX_IMAGE_BYTES) and max_tokens (AI_DEFAULT_MAX_TOKENS when it names
 *  none, at most AI_MAX_TOKENS); with the most it can use. */
export function checkWorkersText(raw: Record<string, unknown>): { inputs: Record<string, unknown>; inTokens: number; maxOut: number } | { error: string } {
  let images = 0;
  let tooBig = false;
  let text: string;
  try {
    text = JSON.stringify(raw, (k, v) => {
      if (k === "url" && typeof v === "string" && v.startsWith("data:")) {
        images++;
        if (Math.floor(((v.length - v.indexOf(",") - 1) * 3) / 4) > AI_MAX_IMAGE_BYTES) tooBig = true;
        return "";
      }
      return v;
    });
  } catch {
    return { error: "The inputs must be plain JSON." };
  }
  if (tooBig) return { error: `An image is at most ${AI_MAX_IMAGE_BYTES / 1024 / 1024} MB: make it smaller first.` };
  if (images > AI_MAX_IMAGES) return { error: `At most ${AI_MAX_IMAGES} images per call.` };
  if (text.length > AI_MAX_INPUT_CHARS) return { error: `The inputs are ${text.length.toLocaleString("en-US")} characters; at most ${AI_MAX_INPUT_CHARS.toLocaleString("en-US")} per call. Send less (the most relevant passages), or split it.` };
  // Responses' shape names max_output_tokens, chat's max_tokens
  const key = raw.input !== undefined && raw.messages === undefined && raw.prompt === undefined ? "max_output_tokens" : "max_tokens";
  const asked = raw[key];
  if (asked !== undefined && (typeof asked !== "number" || !Number.isInteger(asked) || asked < 1 || asked > AI_MAX_TOKENS)) return { error: `${key} must be a whole number from 1 to ${AI_MAX_TOKENS.toLocaleString("en-US")}.` };
  const maxOut = (asked as number | undefined) ?? AI_DEFAULT_MAX_TOKENS;
  return { inputs: { ...raw, [key]: maxOut }, inTokens: estimateTokens(text) + images * AI_IMAGE_TOKENS + (raw.tools ? AI_TOOL_PROMPT_TOKENS : 0), maxOut };
}

/** What a Workers AI call cost when it reported no neurons, in neurons:
 *  a text answer's tokens, or any other call's inputs, at the catalog's
 *  price; null: no price. */
function catalogNeurons(m: AiModelInfo, out: unknown, inputs: Record<string, unknown>, inTokens: number): number | null {
  if (!m.price) return null;
  if (m.kind === "text") {
    const meter = new UsageMeter("workers-ai");
    meter.add(out);
    const use = meter.use(inTokens);
    const p = tokenPrices(m.price, use.input + use.cacheRead, m.id);
    return p ? tokensUsd(p, use) / NEURON_USD : null;
  }
  const usd = mostUsd(m, inputs, inTokens);
  return usd === null ? null : usd / NEURON_USD;
}

/** A Workers AI answer that is bytes (speech, some images), with its type */
class Bytes {
  constructor(
    readonly bytes: Uint8Array,
    readonly type: string
  ) {}
}

/** What the app gets: a text model's answer always has `response`; an
 *  image model's is { image: Uint8Array, contentType }, whether the model
 *  answered bytes, base64 or a link; other bytes (speech) a Uint8Array. */
async function shapeOutput(deps: AiDeps, m: AiModelInfo, out: any): Promise<unknown> {
  if (out instanceof Bytes) return m.kind === "image" ? { image: out.bytes, contentType: /^image\//.test(out.type) ? out.type : sniffImage(out.bytes) } : out.bytes;
  if (m.kind === "image" && out && typeof out === "object") {
    const given = out.image ?? out.images?.[0] ?? out.data?.[0]?.b64_json ?? out.data?.[0]?.url;
    if (typeof given === "string") {
      const image = await imageBytes(deps, given);
      return { image, contentType: sniffImage(image) };
    }
  }
  if (m.kind === "text" && out && typeof out === "object" && out.response === undefined) {
    const content = answerText(out);
    if (content !== null) return { ...out, response: content };
  }
  return out;
}

/** An image given as base64, a data: URL or an https link, as bytes. */
async function imageBytes(deps: AiDeps, v: string): Promise<Uint8Array> {
  if (/^https:\/\//i.test(v)) {
    const res = await (deps.fetch || fetch)(v);
    const bytes = res.ok && res.body ? await readAll(res.body, AI_MAX_IMAGE_ANSWER_BYTES) : null;
    if (!bytes) throw new AiError("AI: the image couldn't be read.", 502, "model_failed");
    return bytes;
  }
  const s = atob(v.replace(/^data:[^,]*,/, ""));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** An image's type from its first bytes. */
export function sniffImage(b: Uint8Array): string {
  if (b[0] === 0x89 && b[1] === 0x50) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x47 && b[1] === 0x49) return "image/gif";
  if (b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return "application/octet-stream";
}

/** The answer's text in OpenAI's shapes: chat completions (choices) or
 *  Responses (output items of type "message"); null when neither. */
function answerText(out: unknown): string | null {
  const o = out as any;
  if (Array.isArray(o.choices)) return typeof o.choices[0]?.message?.content === "string" ? o.choices[0].message.content : null;
  if (Array.isArray(o.output)) {
    const parts = o.output.filter((x: any) => x?.type === "message").flatMap((x: any) => (Array.isArray(x.content) ? x.content : []));
    const texts = parts.filter((p: any) => p?.type === "output_text" && typeof p.text === "string").map((p: any) => p.text);
    return texts.length ? texts.join("") : null;
  }
  return null;
}

/** What the app is told when the model or the gateway fails: the status or
 *  error code only (the details go to our logs). */
export function failureText(message: string): string {
  const code = /^\s*(\d{3,5})\b/.exec(message)?.[1];
  return code ? `AI: the model failed (${code}). Try again, or try another model.` : "AI: the model failed. Try again, or try another model.";
}

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** One env.AI.run of an app: a model the company may use, held in its day
 *  and budget at the most it can cost, run on Workers AI or the gateway,
 *  and billed what it cost. Throws AiError with our words. */
export async function runAppAi(deps: AiDeps, caller: { companyId: string; tier: Tier; app?: string }, model: string, given: unknown): Promise<unknown> {
  if (!given || typeof given !== "object" || Array.isArray(given)) throw new AiError("The second argument of env.AI.run is an object: the model's inputs, e.g. { messages: [...] } or { prompt }.");
  let inputs = given as Record<string, unknown>;
  const m = await usableModel(deps, caller.companyId, model, caller.tier === "paid" ? "paid" : "free");
  if (m.via === "workers-ai" && !deps.ai) throw new AiError("AI isn't available right now.", 503, "unavailable");
  // Text through the gateway, and streams: in the formats of app-ai-api.ts
  if (m.kind === "text" && (m.via === "gateway" || inputs.stream)) return runWireInputs(deps, caller, m, inputs);
  let inTokens: number;
  let most: number | null;
  if (m.kind === "text") {
    const c = checkWorkersText(inputs);
    if ("error" in c) throw new AiError(c.error);
    inputs = c.inputs;
    inTokens = c.inTokens;
    const p = tokenPrices(m.price, "most");
    most = p ? inTokens * p.input + c.maxOut * p.output : null;
  } else {
    try {
      inTokens = estimateTokens(JSON.stringify(inputs, (_, v) => (typeof v === "string" && v.length > 10_000 ? "" : v)));
    } catch {
      inTokens = 0;
    }
    most = mostUsd(m, inputs, inTokens);
    if (most === null && m.via === "gateway") throw new AiError(`${m.id}: what this call can cost can't be told from its inputs, so it can't be billed. Send the audio as bytes or base64 (not a stream).`);
  }
  const held = await reserveAi(deps, caller, holdNeurons(m, most), m.id);
  const meta = { companyId: caller.companyId, app: caller.app || "" };
  const doFetch = deps.fetch || fetch;
  if (m.via === "workers-ai") {
    let r: Awaited<ReturnType<typeof runWorkersAi>>;
    try {
      r = await runWorkersAi(deps.ai!, m.id, inputs);
    } catch (e) {
      await held.release();
      logAiFailure(caller, m.id, String((e as Error)?.message || e));
      throw workersAiError(m.id, e);
    }
    // (an answer that can't be read: its prompt at least)
    const neurons = r.neurons ?? catalogNeurons(m, r.unread ? {} : r.out, inputs, inTokens);
    if (neurons === null && !m.price && !r.unread) await deps.unmetered?.(m.id, caller.companyId);
    await held.settle(neurons);
    if (r.unread) throw new AiError("AI: the answer couldn't be read.", 502, "model_failed");
    return shapeOutput(deps, m, r.out);
  }
  let r: { out: unknown; logId: string | null };
  try {
    r = await runGateway(m.gateway!, doFetch, m.id, inputs, meta);
  } catch (e) {
    // It ran, but its answer can't be read: billed all the same
    if (e instanceof GatewayUnread) {
      await settleGateway(deps, m.gateway!, held, e.logId, most);
      logAiFailure(caller, m.id, "200");
      throw new AiError("AI: the answer couldn't be read.", 502, "model_failed");
    }
    await held.release();
    logAiFailure(caller, m.id, e instanceof AiError ? String(e.status) : String((e as Error)?.message || e));
    throw e instanceof AiError ? e : workersAiError(m.id, e);
  }
  await settleGateway(deps, m.gateway!, held, r.logId, most);
  return shapeOutput(deps, m, r.out);
}

/** A gateway call that isn't text, billed: the cost its log gives, else
 *  its catalog price for these inputs (`most`), else its hold; plus the
 *  fee. After the answer (waitUntil) where there is one. */
async function settleGateway(deps: AiDeps, gateway: GatewayConfig, held: AiReservation, logId: string | null, most: number | null): Promise<void> {
  const billed = gatewayNeurons(gateway, deps.fetch || fetch, logId, deps.wait || pause).then((n) => held.settle(n ?? (most === null ? null : (most * (1 + UNIFIED_BILLING_FEE)) / NEURON_USD)));
  if (deps.waitUntil) deps.waitUntil(billed.catch((e) => console.error("ai gateway cost failed", String(e).slice(0, 200))));
  else await billed;
}

/** A failed call in our logs: its code only. A provider's message can
 *  quote the prompt, so it is never logged. */
export function logAiFailure(caller: { companyId: string; app?: string }, model: string, message: string) {
  console.error(JSON.stringify({ app_ai_failed: /^\s*(\d{3,5})\b/.exec(message)?.[1] || "no code", model, company: caller.companyId, app: caller.app }));
}

export interface AppAIProps {
  companyId: string;
  app: string;
  env: AppEnv;
  tier: Tier;
}

/** The company DO's part of a call (company-do.ts). */
interface AiHolds {
  appAiHold(app: string, env: AppEnv, id: string, neurons: number): Promise<string | null>;
  appAiSettle(id: string, neurons: number): Promise<void>;
}

/** What a call of one app environment needs (env.AI and app-ai-api.ts). */
export function aiDeps(env: Env, p: AppAIProps, waitUntil: (p: Promise<unknown>) => void): AiDeps {
  const company = () => companyDo(env, p.companyId) as unknown as AiHolds;
  const meter = (n: number) => usageBuffer.add(companySink(env), p.companyId, p.app, "ai_neurons", n, waitUntil);
  // Calls this company couldn't hold: while a deploy rolls out, its object
  // may still run the version before holds. Metered after, as then
  const unheld = new Set<string>();
  return {
    ai: env.AI as unknown as AiDeps["ai"],
    db: env.DB,
    catalog: () => aiCatalog(env),
    meter,
    budget: {
      hold: async (id, n) => {
        try {
          return await company().appAiHold(p.app, p.env, id, n);
        } catch (e) {
          if (!/does not implement the method/i.test(String(e))) throw e;
          unheld.add(id);
          return null;
        }
      },
      settle: async (id, n) => {
        if (unheld.delete(id)) return void (n > 0 && meter(n));
        for (let i = 0; ; i++) {
          try {
            return await company().appAiSettle(id, n);
          } catch (e) {
            // Not settled: the company counts it at its most once it is
            // too old (CompanyUsage.expireHolds)
            if (i >= 3) return console.error(JSON.stringify({ app_ai_not_settled: String(e).slice(0, 200), company: p.companyId, app: p.app, neurons: n }));
            await new Promise((r) => setTimeout(r, 250 * 2 ** i));
          }
        }
      }
    },
    gateway: gatewayConfig(env),
    zdrGateway: zdrGatewayConfig(env),
    region: () => companyRegion(env, p.companyId),
    waitUntil,
    unmetered: (model, companyId) => markUnmetered(env.DB, model, companyId)
  };
}

export class AppAI extends WorkerEntrypoint<Env, AppAIProps> {
  // env.FILES: each key in its company's bucket (region-files.ts)
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, regionEnv(env));
  }
  async run(model: string, inputs: unknown): Promise<unknown> {
    const p = (this.ctx.props || {}) as AppAIProps;
    const wait = (x: Promise<unknown>) => this.ctx.waitUntil?.(x);
    try {
      if (!p.companyId || !p.app) throw new AiError("AI isn't available for this app.");
      const call = runAppAi(aiDeps(this.env, p, wait), p, String(model), inputs);
      // A visitor who leaves ends the app's request: the call is still
      // counted
      wait(call.catch(() => {}));
      return await call;
    } catch (e) {
      if (e instanceof AiError) throw new Error(e.message);
      console.error("app ai failed", String((e as Error)?.name || "Error"));
      throw new Error("AI: something went wrong. Try again.");
    }
  }
  async models() {
    const p = (this.ctx.props || {}) as AppAIProps;
    return aiModelList(aiDeps(this.env, p, (x) => this.ctx.waitUntil?.(x)));
  }
}
