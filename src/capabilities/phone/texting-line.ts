// Where a company's registration for texting US numbers stands, in one plain
// line (texting.ts does the work). Its own file: phone.ts shows the line.

/** The name phone_texting.facts_sealed is encrypted under (secrets.ts) */
export const TEXTING_FACTS_NAME = "phone:texting-facts";

export type TextingRoute = "local" | "tollfree";
export type TextingStep = "number" | "business" | "brand" | "campaign" | "review" | "done";

export interface TextingRow {
  company_id: string;
  user_id: string;
  route: TextingRoute;
  state: "draft" | "working" | "wallet" | "fix" | "live";
  step: TextingStep;
  problem: string | null;
  facts_sealed: string | null;
  texts: string;
  data: string;
  next_at: string;
  lease: string | null;
  lease_until: string | null;
  created_at: string;
  updated_at: string;
}

/** The company's registration, or null (none, or migration 0210 not run) */
export async function textingRow(db: D1Database, companyId: string): Promise<TextingRow | null> {
  return db.prepare(`SELECT * FROM phone_texting WHERE company_id = ?`).bind(companyId).first<TextingRow>().catch(() => null);
}

/** phone_compliance.detail without Twilio's words (they can quote what was filled in); what we need stays, like the campaign's
 *  service. Also from a row that was cut in the middle (save() did, until 27 Dec 2026): that isn't JSON, and json_extract would stop the statement */
export const NO_WORDS = `CASE WHEN json_valid(detail) THEN NULLIF(json_remove(detail, '$.errors', '$.failure', '$.evaluation', '$.edit'), '{}')
    WHEN instr(detail, '"service":"') > 0 THEN json_object('service', substr(detail, instr(detail, '"service":"') + 11, 34)) END`;

/** Twilio's records of a registration that ended here: kept under this kind,
 *  so nothing uses them; the ones with a fee are deleted at Twilio (texting.ts sweep) */
const retire = (kinds: string) => `UPDATE phone_compliance SET kind = 'old_' || kind, label = 'from before', updated_at = ?3,
    detail = CASE WHEN kind = 'campaign' THEN ${NO_WORDS} END
  WHERE company_id = ?2 AND ${kinds}`;
const TEXTS = `kind IN ('campaign', 'service', 'tollfree')`;
const WHO = `(kind IN ('profile', 'a2p_profile', 'brand') OR (kind = 'address' AND label LIKE 'texting, %'))`;
/** Stopped by the founder: the texts' records go; `who`: the business's too. ?2 company, ?3 now */
export const retireSql = (who: boolean): string => retire(who ? `(${TEXTS} OR ${WHO})` : TEXTS);

/** The company has another owner (?1; ?2 company, ?3 now): what the one before
 *  filled in goes, and nothing is paid before the new one says yes. A
 *  registration that is on stays on; its page offers to make it anew.
 *  Each statement can take " AND <condition>" after it (handover.ts). */
export const NEW_OWNER_SQL: readonly string[] = [
  retire(`(kind = 'profile' OR ((${TEXTS} OR ${WHO}) AND NOT EXISTS (SELECT 1 FROM phone_texting t WHERE t.company_id = ?2 AND t.state = 'live')))`),
  // One that is on stays: without Twilio's words from the time before
  `UPDATE phone_compliance SET detail = ${NO_WORDS}, updated_at = ?3 WHERE company_id = ?2 AND detail IS NOT NULL AND (${TEXTS} OR ${WHO})`,
  `UPDATE phone_texting SET user_id = ?1, facts_sealed = NULL, texts = '{}', lease = NULL, lease_until = NULL, updated_at = ?3,
      problem = CASE WHEN state IN ('live', 'draft') THEN NULL ELSE 'The company has a new owner. Fill in the business and say yes again: nothing goes on, and nothing is paid, before that.' END,
      step = CASE WHEN state = 'live' THEN 'done' ELSE 'number' END,
      state = CASE WHEN state IN ('live', 'draft') THEN state ELSE 'fix' END,
      data = json_set(json_remove(data, '$.agreed', '$.allowed', '$.attempt', '$.again', '$.numberCents', '$.brandUpdates', '$.fails', '$.tell', '$.told'), '$.handed', 1, '$.cut', ?3)
    WHERE company_id = ?2 AND user_id != ?1`
];

const WORKING: Record<TextingRoute, Partial<Record<TextingStep, string>>> = {
  local: {
    number: "getting the number, step 1 of 3",
    business: "sending the business details, step 1 of 3",
    brand: "waiting for the carriers to check the business, step 2 of 3 (usually minutes, sometimes a week or more)",
    campaign: "waiting for the carriers to check the texts, step 3 of 3 (up to 5 business days, sometimes longer)"
  },
  tollfree: {
    number: "getting the number, step 1 of 2",
    review: "waiting for the carriers to check the business and the texts, step 2 of 2 (about 3 business days)"
  }
};

export function textingText(t: TextingRow | null): string {
  if (!t || t.state === "draft") return `not registered: the company can receive texts, not send them to US numbers${t && /"ending":/.test(t.data) ? " (ending the stopped registration at Twilio goes on by itself)" : ""}`;
  const number = numberOf(t);
  if (t.state === "live") return `on${number ? `, from ${number}` : ""}${handedOver(t) ? " (registered by the owner before: if the business changed, stop it on the page and register anew)" : ""}`;
  if (t.state === "fix") return `stopped, the founder must change something: ${t.problem ?? ""}`;
  if (t.state === "wallet") return `paused: ${t.problem ?? "not enough credit in the usage wallet"}`;
  return WORKING[t.route][t.step] ?? "under way";
}

export function numberOf(t: TextingRow): string | null {
  try {
    return (JSON.parse(t.data) as { number?: string }).number ?? null;
  } catch {
    return null;
  }
}

/** On since before the company changed hands, and the new owner said no yes of their own yet */
export function handedOver(t: TextingRow): boolean {
  try {
    const d = JSON.parse(t.data) as { handed?: unknown; agreed?: unknown };
    return !!d.handed && !d.agreed;
  } catch {
    return false;
  }
}

/** For everyone in the team (phoneStatus): the carriers' own words can name the
 *  person who represents the business, so those are the owner's (paperwork) */
export async function textingLine(db: D1Database, companyId: string): Promise<string> {
  const t = await textingRow(db, companyId);
  return t?.state === "fix" ? "stopped: the owner must change something (phoneStatus paperwork says what)" : textingText(t);
}
