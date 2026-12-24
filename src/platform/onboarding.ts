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
// call, kept 7 days. The last one ran out on 23 December 2026; nothing reads
// or writes the column now.
//
// No imports: the pages and mcp.ts use it as it is.

/** The first session's last question, once the first piece of work is
 *  done (the start-my-business skill's Done) */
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
 *  not the first question. "I installed <brand>. Read my plan and start on it"
 *  (connect-welcome.ts) and "I installed it" (the interview, the /add pages) lead here.
 *  Nothing here assumes the plan's shape (days, a "day 1"): what they saved
 *  is their context, whatever it holds (Jan, 18 Dec 2026). The file it is
 *  saved as is the interview's own (first-run.ts FIRST_PLAN_FILE). */
export function firstPlanStep(): string {
  return (
    `The founder saved their plan and business summary after OpenPolsia's interview: whoami's firstPlan. Don't ask the first question; go on with that plan. ` +
    `Make their company from firstPlan.summary now (createCompany {"method": "existing", "text": "<the business in a line>"} for a business they run, else {"method": "idea", "text": "<the idea in a line>"}), then the start-my-business skill: for a business they run first "The first post", then "Live in minutes"; for an idea "Live in minutes", then "The first post" with its link. ` +
    `With their OK, save the plan as plans/first-7-days.md (writeFile) and the summary in FIRM.md, and do the plan's first piece of work with them. ` +
    DAILY_IDEAS_LAST
  );
}

/** The user has no company yet (only they see the onboarding). */
export async function hasNoCompany(db: D1Database, userId: string): Promise<boolean> {
  return !(await db.prepare(`SELECT 1 AS x FROM "company" WHERE user_id = ? LIMIT 1`).bind(userId).first());
}

/** ... and is in nobody else's either (members.ts). */
export async function inNoCompany(db: D1Database, userId: string): Promise<boolean> {
  return !(await db.prepare(`SELECT 1 AS x FROM "company" WHERE user_id = ?1 UNION ALL SELECT 1 FROM company_member WHERE user_id = ?1 LIMIT 1`).bind(userId).first());
}

/** SQL: user `u` has no open invite to their own verified address; `now` is
 *  the parameter with the time. */
export const noOpenInvite = (now: string) =>
  `NOT EXISTS (SELECT 1 FROM company_invite i WHERE u.emailVerified = 1 AND lower(i.email) = lower(u.email) AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ${now})`;
