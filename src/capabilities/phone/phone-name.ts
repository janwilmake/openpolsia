// A phone number's name, the founder's own word for it ("Support line"):
// phone_number.name (migration 0226). Given when it is bought or later
// (phone-tools.ts), shown in phoneStatus and our inbox app. Nothing at Twilio
// changes: callers never see it.
import { cleanName } from "../social/social-http";
import type { PhoneNumberRow } from "./phone";

export const NUMBER_NAME_MAX = 40;

/** One line of text, or null: not a name */
export function cleanNumberName(v: unknown): string | null {
  const s = (cleanName(v) ?? "").replace(/\s+/g, " ");
  return s && s.length <= NUMBER_NAME_MAX ? s : null;
}
export const NAME_RULE = `numberName: a short name for the number, at most ${NUMBER_NAME_MAX} characters, like "Support line".`;

/** Names one of the company's numbers, as liveNumbers has it. */
export async function nameNumber(db: D1Database, row: Pick<PhoneNumberRow, "sid" | "company_id">, name: string, now = new Date().toISOString()): Promise<boolean> {
  try {
    const r = await db.prepare(`UPDATE phone_number SET name = ?, updated_at = ? WHERE sid = ? AND company_id = ? AND released_at IS NULL`).bind(name, now, row.sid, row.company_id).run();
    return (r.meta?.changes ?? 0) > 0;
  } catch (e) {
    console.error("phone: a number's name not saved", row.company_id, String((e as Error)?.message || e).slice(0, 120));
    return false;
  }
}
