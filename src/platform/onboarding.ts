// A brand-new founder's first company. Nobody is asked about it on a page
// any more (16 December 2026): after the home page's sign-in their own AI
// interviews them and makes a 7-day plan (first-run.ts, 18 December 2026;
// the plan they saved there: whoami firstPlan), and someone who connects an AI
// straight away signs in, allows it and is back in their AI. There the AI
// asks one short question in the chat (firstCompanyStep, said in whoami and
// the server instructions: mcp-account.ts, mcp.ts) and makes the company.
//
// Before that, /start and the pages before Allow asked it and stored the
// answer on the user (user.onboarding, migration 0051) for the agent's first
// call. Nothing writes it now; a stored one still waits up to
// ONBOARDING_TTL_MS and is done as before (onboardingStep). From 24 December
// 2026 none is left: then everything about user.onboarding here, in
// mcp-account.ts and mcp.ts can go (the column may stay).
// createCompany clears it; once the founder has any company, or is in
// someone else's, the agent isn't told.
//
// No imports: the pages and mcp.ts use it as it is.

/** The first session's last question, once the first piece of work is
 *  done (start.md's "Every morning", the start-my-business skill's Done) */
export const DAILY_IDEAS_LAST =
  `The first piece of work done, their first post out or refused, and whoami's dailyIdeas not on: your last question, one line: "Shall I check in every morning and email you the next step?" Yes: set it up now (setup-routines skill). No: don't ask again in this chat.`;

/** The one question a founder without a company is asked, in the chat */
export const FIRST_QUESTION = "What's your website or LinkedIn (or another social)? Or tell me your idea in one sentence.";

/** What the agent does first for a founder with no company and nothing
 *  stored, said the same in whoami and the server instructions. (The next
 *  steps after it: the start-my-business skill.) */
export function firstCompanyStep(): string {
  return (
    `The founder has no company yet. Ask them this one question, in their language, and nothing else first: "${FIRST_QUESTION}" ` +
    `Not when they come from OpenPolsia's interview (this chat has their plan and business summary, or whoami's firstPlan has the ones they saved): then make the company from the summary as below, with their OK save the plan as plans/first-7-days.md (writeFile) and the summary in FIRM.md, and do the plan's first piece of work with them. ${DAILY_IDEAS_LAST} ` +
    `A link: look at that public page only. Their business: createCompany {"method": "existing", "text": "<the business in a line>", "link": "<the link>"} (the link is kept with their profile, so we can look at it too). A page about them, not a business: ask in one line what they want to start. ` +
    `An idea: createCompany {"method": "idea", "text": "<their sentence>"}. ` +
    `Then at once the start-my-business skill: for a business they already run first "The first post"; step "Live in minutes": name and address, the founder's one yes to put the page live there, then the landing page with a working sign-up form, live; give them the address. An idea: then "The first post", with that link.`
  );
}

/** What the agent does first for a founder with no company who saved a plan
 *  after OpenPolsia's interview (whoami firstPlan): go on with that plan,
 *  not the first question. "I connected", "Read my plan and start on it"
 *  (connect-welcome.ts) and "say I connected" (the /add pages) lead here.
 *  Nothing here assumes the plan's shape (days, a "day 1"): what they saved
 *  is their context, whatever it holds (Jan, 18 Dec 2026). The file it is
 *  saved as is the interview's own (first-run.ts FIRST_PLAN_FILE).
 *  unverified: emailed with only their code (plan-mail.ts): ask first. */
export function firstPlanStep(unverified = false): string {
  return (
    `The founder saved their plan and business summary after OpenPolsia's interview: whoami's firstPlan. Don't ask the first question; go on with that plan. ` +
    (unverified ? `It was emailed from an address that wasn't verified: show them the summary in one line and ask if it is theirs before you use it. ` : "") +
    `Make their company from firstPlan.summary now (createCompany {"method": "existing", "text": "<the business in a line>"} for a business they run, else {"method": "idea", "text": "<the idea in a line>"}), then the start-my-business skill: for a business they run first "The first post", then "Live in minutes"; for an idea "Live in minutes", then "The first post" with its link. ` +
    `With their OK, save the plan as plans/first-7-days.md (writeFile) and the summary in FIRM.md, and do the plan's first piece of work with them. ` +
    DAILY_IDEAS_LAST
  );
}

/** A choice stored before 16 December 2026: "surprise" was one of them */
type OnboardingMethod = "idea" | "existing" | "surprise";
const ONBOARDING_METHODS: OnboardingMethod[] = ["idea", "existing", "surprise"];
const LINE_MAX = 500;

export interface Onboarding {
  method: OnboardingMethod;
  /** "idea" and "existing": the founder's words */
  text?: string;
  /** "surprise": a page about the founder, if they gave one */
  link?: string;
  /** When they chose it */
  at: string;
}

/** One line: control characters out, spaces collapsed. */
const oneLine = (v: unknown) =>
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, " ").replace(/\s+/g, " ").trim() : "";

/** The user has no company yet (only they see the onboarding). */
export async function hasNoCompany(db: D1Database, userId: string): Promise<boolean> {
  return !(await db.prepare(`SELECT 1 AS x FROM "company" WHERE user_id = ? LIMIT 1`).bind(userId).first());
}

/** ... and is in nobody else's either (members.ts). */
export async function inNoCompany(db: D1Database, userId: string): Promise<boolean> {
  return !(await db.prepare(`SELECT 1 AS x FROM "company" WHERE user_id = ?1 UNION ALL SELECT 1 FROM company_member WHERE user_id = ?1 LIMIT 1`).bind(userId).first());
}

/** The stored choice, read back as one of ours, or null. */
export function parseOnboarding(raw: string | null | undefined): Onboarding | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    if (!o || !(ONBOARDING_METHODS as string[]).includes(o.method)) return null;
    const text = oneLine(o.text).slice(0, LINE_MAX);
    const link = oneLine(o.link).slice(0, LINE_MAX);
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
    (o.method === "existing" ? `Their business runs already: the skill's "The first post" comes before 2). ` : "") +
    `2) The start-my-business skill, step "Live in minutes", at once: updateCompany (a short name and slug you pick), one line asking the founder's yes to put the page live at its address (the only time you ask), then the landing page with a working sign-up form, deployApp, testApp and testAppWrite (POST /signup), promoteApp; give the founder the live address. ` +
    `3) Then ${o.method === "existing" ? "" : `"The first post", with that address, and `}the rest of the skill.${surprise} createCompany clears this choice.`
  );
}
