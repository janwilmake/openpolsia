// AI on the phone (phone-ai.ts) is off until the company's owner turns it on,
// on our page /phone/ai (phone-ai-page.ts), signed in and with their passkey.
// That is also their permission for OpenAI as our sub-processor (dpa.html,
// section 5), so every yes is a row: who, when, the text word for word, the
// terms and the DPA it goes with (phone_ai_optin, migration 0217). Off is one
// click, without a passkey: no AI starts after it.
//
// PHONE_AI_COMPANIES is ours: empty, nobody has an AI, whatever they turned
// on. "*": every company whose owner turned it on. A company id: that company
// without the page. Only for our own companies: a customer's owner must have
// said yes themselves.
import { recordAudit } from "../../platform/audit";
import { dpaText } from "../../platform/company-dpa";
import { PHONE_AI_TERMS } from "../../platform/phone-ai-terms";
import { recordAccepted } from "../../platform/terms-versions";
import type { Env } from "../../platform/types";
import { phoneOrigin } from "./phone-keys";
import { phoneAiOff, phoneAiYes, missingOptin, namedForAi, type AiEnv } from "./phone-ai-gate";

export const PHONE_AI_PATH = "/phone/ai";

/** Owners can turn it on: open to all, and the terms with it are in force and published */
export async function phoneAiOffered(env: AiEnv, now = Date.now()): Promise<boolean> {
  if (!env.OPENAI_VOICE_KEY || !namedForAi(env).includes("*") || now < Date.parse(PHONE_AI_TERMS.effectiveAt)) return false;
  return !!(await env.DB.prepare(`SELECT 1 AS x FROM terms_version WHERE id = ? AND effective_at <= ?`).bind(PHONE_AI_TERMS.id, new Date(now).toISOString()).first().catch(() => null));
}

/** The founder's page for a company, on its brand's site */
const phoneAiLink = async (env: Pick<Env, "DB" | "LOCAL_DEV" | "BETTER_AUTH_URL">, companyId: string): Promise<string> => `${await phoneOrigin(env, companyId)}${PHONE_AI_PATH}?company=${encodeURIComponent(companyId)}`;

/** For phoneStatus: where it stands, and the owner's link; null: nothing to offer */
export async function phoneAiLine(env: AiEnv & Pick<Env, "LOCAL_DEV" | "BETTER_AUTH_URL">, companyId: string, now = Date.now()): Promise<string | null> {
  const how = "How to set it up: readSkill add-phone, file ai.md";
  if (!(await phoneAiOff(env, companyId))) {
    const yes = await phoneAiYes(env.DB, companyId);
    return `on: an AI may answer and make this company's calls${yes ? ` (its owner turned it on on ${yes.at.slice(0, 10)}, and can turn it off at ${await phoneAiLink(env, companyId)})` : ""}. ${how}`;
  }
  if (!(await phoneAiOffered(env, now))) return null;
  return `off. Only the company's owner can turn it on, signed in and with a passkey: ${await phoneAiLink(env, companyId)} (the page has the price, what OpenAI gets and what they agree to; a founder's first passkey works 24 hours after they add it). ${how}`;
}

/** The owner's click on the page (phone-ai-page.ts checked it is them, on our
 *  page, and for on: their passkey). agreed: the text they saw. */
export async function setPhoneAi(env: Env, companyId: string, on: boolean, who: { userId: string; label?: string | null }, agreed: string, now = Date.now()): Promise<{ on: boolean } | { error: string }> {
  const db = env.DB;
  const at = new Date(now).toISOString();
  const said = (detail: string) => recordAudit(db, { companyId, kind: "user", actorId: who.userId, label: who.label ?? null, via: "page", signedIn: "website", action: "company.phoneAi", detail });
  try {
    if (!on) {
      const r = await db.prepare(`UPDATE phone_ai_optin SET off_at = ?2, off_by = ?3 WHERE company_id = ?1 AND off_at IS NULL`).bind(companyId, at, who.userId).run();
      if (r.meta?.changes) await said("off");
      return { on: false };
    }
    if (!(await phoneAiOffered(env, now))) return { error: "This isn't available yet. Try again later." };
    const dpa = await dpaText(env, now);
    // Only while they own it: a handover can come in between
    const mine = `EXISTS (SELECT 1 FROM "company" WHERE id = ?1 AND user_id = ?3)`;
    const [, added] = await db.batch([
      db.prepare(`UPDATE phone_ai_optin SET off_at = ?2, off_by = 'handover' WHERE company_id = ?1 AND off_at IS NULL AND on_by != ?3 AND ${mine}`).bind(companyId, at, who.userId),
      db
        .prepare(`INSERT OR IGNORE INTO phone_ai_optin (company_id, on_at, on_by, terms_version, dpa_version, agreed) SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE ${mine}`)
        .bind(companyId, at, who.userId, PHONE_AI_TERMS.id, dpa.version, agreed)
    ]);
    if (!added?.meta?.changes) return (await phoneAiYes(db, companyId)) ? { on: true } : { error: "The company changed meanwhile: open the link again." };
  } catch (e) {
    if (missingOptin(e)) return { error: "This isn't available yet. Try again later." };
    throw e;
  }
  await recordAccepted(db, who.userId, "phone-ai", PHONE_AI_TERMS.id, now).catch((e) => console.error("phone ai: terms not recorded", String(e).slice(0, 120)));
  await said(`on, terms ${PHONE_AI_TERMS.id}`);
  return { on: true };
}
