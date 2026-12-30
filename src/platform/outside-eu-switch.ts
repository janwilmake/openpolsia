// The switch "Block AI and phone services outside the EU" of an EU company
// (outside-eu.ts), a card on the company page (pages/account-pages.ts):
//   POST /api/company/<id>/outside-eu {block}   from that page only. On: the
//        company's owner. Off: the owner, with their passkey for this company
//        alone (stepup.ts), used up by it. An admin or a member sees the state
//        and changes nothing: it stops calls and apps for everyone.
//        While they only wait for the owner's yes (outside-eu.ts waits), off
//        is that yes: one click, no passkey (nobody chose the block).
//   /outside-eu/<company id>   its page until 28 Dec 2026: leads to the card,
//        and never changes anything.
// Who and when: the company's row and its activity.
import type { AppsWithModels } from "../capabilities/hosting/apps";
import type { Auth } from "./auth";
import type { Env } from "./types";
import { recordAudit, type AuditActorKind, type SignIn } from "./audit";
import { companyDo } from "./company-region";
import { companyWithRole } from "./members";
import { OUTSIDE_EU_ACTION, OUTSIDE_EU_PATH, forgetOutsideEu, noBlockColumn, outsideEuCardPath, outsideEuState } from "./outside-eu";
import { STEPUP_CLEAR, forOutsideEu, useStepup, verifyHref } from "./stepup";
import { liveNumbers, pausedByOldRule, phoneAccount, resumeForEu, suspendPhone } from "../capabilities/phone/phone";
import { rtkClient } from "../capabilities/meet/meet";
import { switchOffCaptions } from "../capabilities/meet/meet-events";

export const OUTSIDE_EU_NOT_YET = "This setting isn't available yet. Nothing changed.";

/** Turn the block on or off (the caller checked: the owner). Only for an EU
 *  company; who and when on the row and in the company's activity. Already
 *  so: as it is, nothing written. yes: only the yes these services wait for
 *  (outside-eu.ts waits); never lifts a block. */
export async function setOutsideEuBlock(
  db: D1Database,
  companyId: string,
  block: boolean,
  who: { kind: AuditActorKind; userId: string; label?: string | null; via: string; signedIn: SignIn },
  now = Date.now(),
  yes = false
): Promise<{ blocked: boolean; changed: boolean } | { error: string }> {
  let changed: number;
  // On: the old setting's yes (0197, outside_eu_at) goes too. The version
  // before this one reads only that, so a rollback keeps the block
  try {
    const r = yes
      ? await db.prepare(`UPDATE "company" SET outside_eu_waits_at = NULL, outside_eu_at = ?1, outside_eu_by = ?2 WHERE id = ?3 AND user_id = ?2 AND outside_eu_waits_at IS NOT NULL AND outside_eu_at IS NULL AND outside_eu_blocked_at IS NULL`).bind(new Date(now).toISOString(), who.userId, companyId).run()
      : block
      ? await db.prepare(`UPDATE "company" SET outside_eu_blocked_at = ?, outside_eu_blocked_by = ?, outside_eu_at = NULL, outside_eu_by = NULL, outside_eu_waits_at = NULL WHERE id = ? AND region = 'eu' AND outside_eu_blocked_at IS NULL`).bind(new Date(now).toISOString(), who.userId, companyId).run()
      : await db.prepare(`UPDATE "company" SET outside_eu_blocked_at = NULL, outside_eu_blocked_by = NULL, outside_eu_waits_at = NULL WHERE id = ? AND outside_eu_blocked_at IS NOT NULL`).bind(companyId).run();
    changed = Number(r.meta?.changes ?? 0);
  } catch (e) {
    if (noBlockColumn(e)) return { error: OUTSIDE_EU_NOT_YET };
    throw e;
  }
  forgetOutsideEu(companyId);
  if (changed) await recordAudit(db, { companyId, kind: who.kind, actorId: who.userId, label: who.label ?? null, via: who.via, signedIn: who.signedIn, action: OUTSIDE_EU_ACTION, detail: block ? "on" : yes ? "allowed" : "off" });
  const s = await outsideEuState(db, companyId, now).catch(() => null);
  if (block && s && !s.eu) return { error: "This company isn't in the EU: there is nothing to block." };
  return { blocked: s ? s.blocked : block, changed: !!changed };
}

/** After a change: the company's object forgets the switch and its copy of
 *  the apps' phone key and builds its apps' env again (apps.ts phoneKey,
 *  company-do.ts /phone/changed). Blocked: a live phone is suspended at
 *  Twilio (calls running are ended; the numbers stay, phone.ts suspendPhone
 *  "block") and live captions go off at RealtimeKit (meet-events.ts); off: a
 *  phone suspended for it runs again. What fails here is done by the
 *  15-minute checks (phoneTick, meetCron). Waited for: the object forgets
 *  before the answer; the rest after it. */
export async function afterOutsideEuChange(env: Env, ctx: Pick<ExecutionContext, "waitUntil">, companyId: string, blocked: boolean): Promise<void> {
  await Promise.resolve()
    .then(() => companyDo(env, companyId).fetch(new Request("https://do/phone/changed", { method: "POST" })))
    .catch(() => {});
  const later = (what: string, run: () => Promise<unknown>) =>
    ctx.waitUntil(
      Promise.resolve()
        .then(run)
        .catch((e) => console.error(`outside-eu: ${what} not changed`, companyId, String((e as Error)?.message || e).slice(0, 200)))
    );
  later("phone", () => (blocked ? suspendPhone(env, companyId, "block") : resumeForEu(env, companyId)));
  if (blocked) later("captions", () => switchOffCaptions(env.DB, rtkClient(env), companyId));
}

/** Is a secret, by its name, a key of the company's own at an AI maker or service? */
export const aiKeyName = (name: string): boolean =>
  /(^|_)(OPENAI|ANTHROPIC|CLAUDE|GEMINI|GOOGLE_(AI|GENAI|GENERATIVE_AI)|VERTEX|BEDROCK|MISTRAL|GROQ|OPENROUTER|COHERE|DEEPSEEK|XAI|GROK|PERPLEXITY|TOGETHER|FIREWORKS|REPLICATE|HUGGINGFACE|HF|FAL|ELEVENLABS|DEEPGRAM|ASSEMBLYAI|LLM|AI)(_|$)/i.test(name);

/** What a block stops in this company, for the owner before they confirm it */
export interface OutsideEuStops {
  /** Its phone numbers that work now */
  numbers: string[];
  /** Its live apps that use AI models, and those with video calls */
  ai: string[];
  meet: string[];
  /** Of ai: those with an AI maker's own key too (a secret that is set, by its name), which goes on */
  own: string[];
}
/** null: not known just now (the card says so) */
export async function outsideEuStops(env: Env, companyId: string): Promise<OutsideEuStops | null> {
  try {
    const [phone, numbers, uses] = await Promise.all([
      phoneAccount(env.DB, companyId),
      liveNumbers(env.DB, companyId),
      (companyDo(env, companyId) as unknown as { appsWithModels(): Promise<AppsWithModels> }).appsWithModels()
    ]);
    return { numbers: phone?.status === "active" ? numbers.map((n) => n.number) : [], ai: uses.ai, meet: uses.meet, own: uses.ai.filter((n) => uses.secrets.some((x) => x.app === n && x.names.some(aiKeyName))) };
  } catch (e) {
    console.error("outside-eu: what a block stops, not read", companyId, String((e as Error)?.message || e).slice(0, 200));
    return null;
  }
}

/** Its phone is still paused by the rule before the block, whose "Allow" said
 *  it would start again: the card says how it does now. Not read: not said. */
export const phoneStillOff = (env: Env, companyId: string): Promise<boolean> => phoneAccount(env.DB, companyId).then(pausedByOldRule, () => false);

/** The old address: a company's card, whoever asks (that page checks who may
 *  see it); null: not ours. */
export function outsideEuOldAddress(url: URL): string | null {
  const m = url.pathname.match(new RegExp(`^${OUTSIDE_EU_PATH}/([A-Za-z0-9_-]{1,100})/?$`));
  return m ? outsideEuCardPath(m[1]) : null;
}

const API = /^\/api\/company\/([A-Za-z0-9_-]{1,100})\/outside-eu$/;
export async function handleOutsideEuSwitch(request: Request, env: Env, url: URL, auth: Auth, ctx: ExecutionContext): Promise<Response | null> {
  const m = url.pathname.match(API);
  if (!m) return null;
  const answer = (body: Record<string, unknown>, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
  if (request.method !== "POST") return answer({ error: "POST only" }, 405, { Allow: "POST" });
  // A browser that says the post is from our own page (a missing header isn't enough here)
  if (request.headers.get("origin") !== url.origin) return answer({ error: "Use the switch on the company's page." }, 403);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return answer({ error: "Sign in, then try again." }, 401);
  const company = await companyWithRole<{ id: string }>(env.DB, m[1], session.user.id, "member", "c.id");
  if (!company) return answer({ error: "You aren't in this company's team." }, 404);
  if (company.role !== "owner") return answer({ error: "Only the company's owner changes this." }, 403);
  const block = (await request.json<{ block?: unknown }>().catch(() => null))?.block;
  if (typeof block !== "boolean") return answer({ error: "block: true or false" }, 400);
  let clear: Record<string, string> = {};
  // Read fresh: a passkey isn't asked on an old copy, nor left out on one
  forgetOutsideEu(company.id);
  const waits = !block && (await outsideEuState(env.DB, company.id).then((s) => s.waits, () => false));
  if (!block && !waits) {
    const only = forOutsideEu(company.id);
    if (!(await useStepup(request, env, session.user.id, only))) return answer({ error: "Turning the block off needs your passkey.", verify: verifyHref(`${OUTSIDE_EU_PATH}/${company.id}`, only), purpose: only }, 403);
    clear = { "Set-Cookie": STEPUP_CLEAR };
  }
  const out = await setOutsideEuBlock(env.DB, company.id, block, { kind: "user", userId: session.user.id, label: session.user.email, via: "page", signedIn: "website" }, Date.now(), waits);
  if ("error" in out) return answer({ error: out.error }, 400, clear);
  if (out.changed) await afterOutsideEuChange(env, ctx, company.id, out.blocked);
  return answer({ ok: true, blocked: out.blocked }, 200, clear);
}
