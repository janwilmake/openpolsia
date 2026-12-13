// The first company of a brand-new founder: what they want to do, and one
// line about it. Asked on /start (start-flow.ts), or when they connect an AI
// without having been there (the pages before Allow: connect-pages.ts,
// mcp-oauth.ts; only an Allow stores it). The choice waits on the user
// (user.onboarding, migration 0051) until the agent's first call: whoami and
// the server instructions (mcp-account.ts, mcp.ts) tell it to make the
// company with createCompany and put its landing page with a sign-up form
// live at once. createCompany clears it; once the founder has any company,
// or is in someone else's, the agent isn't told.
//
// No imports: the pages and mcp.ts use it as it is.

export type OnboardingMethod = "idea" | "existing" | "surprise";
export const ONBOARDING_METHODS: OnboardingMethod[] = ["idea", "existing", "surprise"];
export const ONBOARDING_TEXT_MAX = 500;

export interface Onboarding {
  method: OnboardingMethod;
  /** "idea" and "existing": the founder's words */
  text?: string;
  /** "surprise": a page about the founder, if they gave one */
  link?: string;
  /** When they chose it */
  at: string;
}

/** What the form had, for showing it again (an error) */
export interface OnboardingInput {
  method: OnboardingMethod;
  text: string;
}

/** One line: control characters out, spaces collapsed. */
const oneLine = (v: unknown) =>
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, " ").replace(/\s+/g, " ").trim() : "";

/** A form's onboarding fields (onboarding: the method,
 *  onboarding_text: the founder's line, or the link for "surprise").
 *  null: skipped (nothing chosen, or "idea"/"existing" left empty).
 *  An error says what to fix; input is what to show again. */
export function onboardingFromForm(p: URLSearchParams): { onboarding: Onboarding | null; input: OnboardingInput } | { error: string; input: OnboardingInput } {
  const asked = p.get("onboarding") || "";
  const text = oneLine(p.get("onboarding_text"));
  const method: OnboardingMethod = (ONBOARDING_METHODS as string[]).includes(asked) ? (asked as OnboardingMethod) : "idea";
  const input = { method, text: text.slice(0, ONBOARDING_TEXT_MAX) };
  if (text.length > ONBOARDING_TEXT_MAX) return { error: `At most ${ONBOARDING_TEXT_MAX} characters.`, input };
  const at = new Date().toISOString();
  if (method === "surprise") {
    if (!text) return { onboarding: { method, at }, input };
    // A bare domain ("jan.example.com/about") is a link too
    const link = /^https?:\/\//i.test(text) ? text : /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(text) ? "https://" + text : "";
    if (!link || /\s/.test(link)) return { error: "The page about you: a web address, or leave it empty.", input };
    return { onboarding: { method, link, at }, input };
  }
  // A method that isn't one of ours, or "idea"/"existing" left empty: skipped
  if (!text || (asked && !(ONBOARDING_METHODS as string[]).includes(asked))) return { onboarding: null, input };
  return { onboarding: { method, text, at }, input };
}

/** The user has no company yet (only they see the onboarding). */
export async function hasNoCompany(db: D1Database, userId: string): Promise<boolean> {
  return !(await db.prepare(`SELECT 1 AS x FROM "company" WHERE user_id = ? LIMIT 1`).bind(userId).first());
}

/** ... and is in nobody else's either (members.ts). */
export async function inNoCompany(db: D1Database, userId: string): Promise<boolean> {
  return !(await db.prepare(`SELECT 1 AS x FROM "company" WHERE user_id = ?1 UNION ALL SELECT 1 FROM company_member WHERE user_id = ?1 LIMIT 1`).bind(userId).first());
}

/** Store the choice, only while the user has no company. */
export async function saveOnboarding(db: D1Database, userId: string, o: Onboarding): Promise<void> {
  await db
    .prepare(`UPDATE "user" SET onboarding = ?1 WHERE id = ?2 AND NOT EXISTS (SELECT 1 FROM "company" WHERE user_id = ?2)`)
    .bind(JSON.stringify(o), userId)
    .run();
}

/** The stored choice, read back as one of ours, or null. */
export function parseOnboarding(raw: string | null | undefined): Onboarding | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    if (!o || !(ONBOARDING_METHODS as string[]).includes(o.method)) return null;
    const text = oneLine(o.text).slice(0, ONBOARDING_TEXT_MAX);
    const link = oneLine(o.link).slice(0, ONBOARDING_TEXT_MAX);
    if (o.method !== "surprise" && !text) return null;
    return { method: o.method, ...(o.method !== "surprise" ? { text } : link ? { link } : {}), at: String(o.at || "") };
  } catch {
    return null;
  }
}

/** How long a stored choice waits for its company. */
export const ONBOARDING_TTL_MS = 7 * 24 * 3600 * 1000;

/** A stored choice that still waits. It is for the first company, made soon
 *  after connecting: an old one (say, left behind when clearing failed and
 *  every company was later deleted) never starts a company by itself. */
export function waitingChoice(raw: string | null | undefined): Onboarding | null {
  const o = parseOnboarding(raw);
  return o && Date.now() - Date.parse(o.at) < ONBOARDING_TTL_MS ? o : null;
}

/** The choice that waits: stored, and the user still has no company of
 *  their own. null otherwise (also when it can't be read). */
export async function pendingOnboarding(db: D1Database, userId: string): Promise<Onboarding | null> {
  try {
    const row = await db
      .prepare(`SELECT onboarding FROM "user" WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM "company" WHERE user_id = ?1)`)
      .bind(userId)
      .first<{ onboarding: string | null }>();
    return waitingChoice(row?.onboarding);
  } catch {
    return null;
  }
}

/** SQL: user `u` has no open invite to their own verified address; `now` is
 *  the parameter with the time. */
export const noOpenInvite = (now: string) =>
  `NOT EXISTS (SELECT 1 FROM company_invite i WHERE u.emailVerified = 1 AND lower(i.email) = lower(u.email) AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ${now})`;

/** ... as the agent is told it: never to someone in another's company or
 *  invited to one, who comes to work there. */
export async function onboardingForAgent(db: D1Database, userId: string): Promise<Onboarding | null> {
  try {
    if (!(await inNoCompany(db, userId))) return null;
    const free = await db.prepare(`SELECT 1 FROM "user" u WHERE u.id = ?1 AND ${noOpenInvite("?2")}`).bind(userId, Date.now()).first();
    return free ? await pendingOnboarding(db, userId) : null;
  } catch {
    return null;
  }
}

/** createCompany made a company: nothing is pending any more. */
export async function clearOnboarding(db: D1Database, userId: string): Promise<void> {
  await db.prepare(`UPDATE "user" SET onboarding = NULL WHERE id = ? AND onboarding IS NOT NULL`).bind(userId).run();
}

/** createCompany's arguments for the choice. */
export function createCompanyArgs(o: Onboarding): Record<string, string> {
  return o.method === "surprise" ? { method: "surprise", ...(o.link ? { link: o.link } : {}) } : { method: o.method, text: o.text ?? "" };
}

/** What the agent does first, said the same in whoami and the server
 *  instructions. The founder's words go in as JSON (data). */
export function onboardingStep(o: Onboarding): string {
  const surprise = o.method === "surprise" ? " Surprise: pick one business that fits the founder (from the link, else ask one question), say it in three lines and build it." : "";
  return (
    `The founder chose their first company when they connected. Do this now, without asking again: 1) createCompany ${JSON.stringify(createCompanyArgs(o))}. ` +
    `2) The start-my-business skill, step "Live in minutes", at once: updateCompany (a short name and slug you pick), the landing page with a working sign-up form, deployApp, testApp and testAppWrite (POST /signup), promoteApp; give the founder the live address. ` +
    `3) Then the rest of the skill.${surprise} createCompany clears this choice.`
  );
}
