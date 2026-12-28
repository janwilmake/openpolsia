// May an AI take this company's calls? Asked for every call (phone-ai.ts), so
// this file is small; the owner's page and its texts: phone-ai-optin.ts.
import type { Env } from "../../platform/types";

export type AiEnv = Pick<Env, "DB" | "OPENAI_VOICE_KEY" | "PHONE_AI_COMPANIES">;

/** Before migration 0217: nobody turned it on */
export const missingOptin = (e: unknown): boolean => /no such table: (main\.)?phone_ai_optin/i.test(String((e as Error)?.message ?? e));
export const namedForAi = (env: AiEnv): string[] => (env.PHONE_AI_COMPANIES || "").split(",").map((s) => s.trim());

/** The yes that counts now: not ended, and by who owns the company now */
export async function phoneAiYes(db: D1Database, companyId: string): Promise<{ at: string; agreed: string } | null> {
  try {
    return await db
      .prepare(`SELECT o.on_at AS at, o.agreed FROM phone_ai_optin o JOIN "company" c ON c.id = o.company_id WHERE o.company_id = ? AND o.off_at IS NULL AND o.on_by = c.user_id`)
      .bind(companyId)
      .first<{ at: string; agreed: string }>();
  } catch (e) {
    if (missingOptin(e)) return null;
    throw e;
  }
}

/** Why this company has no AI on the phone now, or null */
export async function phoneAiOff(env: AiEnv, companyId: string): Promise<string | null> {
  const who = namedForAi(env);
  if (env.OPENAI_VOICE_KEY && companyId) {
    if (who.includes(companyId)) return null;
    if (who.includes("*")) return (await phoneAiYes(env.DB, companyId)) ? null : "the company's owner hasn't turned on AI on the phone";
  }
  return "not available for this company";
}

/** The phone moved to another company of the same owner (phone-move.ts): the
 *  yes goes along, ended where it was. Another owner there: it stays behind. */
export async function movePhoneAi(db: D1Database, from: string, to: string, now = Date.now()): Promise<void> {
  const same = `o.company_id = ?1 AND o.off_at IS NULL AND o.on_by = (SELECT user_id FROM "company" WHERE id = ?1) AND o.on_by = (SELECT user_id FROM "company" WHERE id = ?2)`;
  await db
    .batch([
      db.prepare(`INSERT OR IGNORE INTO phone_ai_optin (company_id, on_at, on_by, terms_version, dpa_version, agreed) SELECT ?2, o.on_at, o.on_by, o.terms_version, o.dpa_version, o.agreed FROM phone_ai_optin o WHERE ${same}`).bind(from, to),
      db.prepare(`UPDATE phone_ai_optin AS o SET off_at = ?3, off_by = 'moved' WHERE ${same}`).bind(from, to, new Date(now).toISOString())
    ])
    .catch((e) => {
      if (!missingOptin(e)) console.error("phone move: the yes to AI not moved", String(e).slice(0, 120));
    });
}

/** The company is deleted for good: its rows stay, as proof, as long as its DPA's */
export async function retirePhoneAi(db: D1Database, companyId: string, now = Date.now()): Promise<void> {
  await db
    .prepare(`UPDATE phone_ai_optin SET off_by = CASE WHEN off_at IS NULL THEN 'deleted' ELSE off_by END, off_at = COALESCE(off_at, ?2), deleted_at = ?2 WHERE company_id = ?1 AND deleted_at IS NULL`)
    .bind(companyId, new Date(now).toISOString())
    .run()
    .catch((e) => {
      if (!missingOptin(e)) throw e;
    });
}
