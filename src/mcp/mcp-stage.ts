// Which skill fits a company now (MCP only, step 5: research/mcp-only.md):
// plain rules on facts OpenPolsia already has, used by whoami (the company
// DO, tools/company.ts) and the MCP server instructions (mcp.ts). The skills
// themselves are served by mcp-skills.ts.
//
// No imports, so the company tools don't pull in the skill files.

export const SKILL_NAMES = ["start-my-business", "weekly-review", "grow", "answer-email", "launch", "add-booking", "add-meetings", "add-phone", "add-support", "bookkeeping", "run-ads", "setup-routines", "client-work", "compliance-pack", "mobile-app", "edit-video"] as const;
export type SkillName = (typeof SKILL_NAMES)[number];
export const isSkillName = (v: unknown): v is SkillName => typeof v === "string" && (SKILL_NAMES as readonly string[]).includes(v);

/** What whoami reads about the company. */
export interface StageFacts {
  /** The website (app "site") has a live version */
  liveWebsite: boolean;
  /** Sign-ups in the website's signups table; when it has none, form
   *  submissions on the website in the last 30 days */
  signUps: number;
  /** Live Stripe payments are set up (verified, charges enabled) */
  livePayments: boolean;
  /** The website has a preview but no live version (only when true):
   *  founders' agents deployed previews and never put them live
   *  (Firmkit company files: research/drop-off.md) */
  previewOnly?: true;
}

export interface NextSkill {
  skill: SkillName;
  why: string;
}

/** The skills to read next, in an answer that finished a milestone
 *  (nextSkills): a company's first app put live (apps.ts promote), and a
 *  new own domain (mcp.ts). An AI that never read them launched without a
 *  privacy page for its sign-up form and without telling anyone */
export const FIRST_LIVE_SKILLS = "launch (legal pages, incl. privacy for a sign-up form) and grow (distribution)";
export const NEW_DOMAIN_SKILLS = 'launch, step 4 "Tell people", once the domain works';

/** The rules, as the server instructions say them. */
export const STAGE_RULES =
  "No company or no live website: start-my-business. A live website without sign-ups: grow. Sign-ups but no live payments: launch. Otherwise: grow again.";

/** The skill for this stage (null: the founder has no company). */
export function nextSkill(facts: StageFacts | null): NextSkill {
  if (!facts) return { skill: "start-my-business", why: "The founder has no company yet." };
  if (!facts.liveWebsite && facts.previewOnly)
    return { skill: "start-my-business", why: 'The website has a preview, but nothing is live: nobody else can see it. Show the founder the preview and, with their OK, promoteApp "site".' };
  if (!facts.liveWebsite) return { skill: "start-my-business", why: "The website isn't live yet." };
  if (facts.signUps <= 0) return { skill: "grow", why: "The website is live but has no sign-ups yet." };
  if (!facts.livePayments) return { skill: "launch", why: "There are sign-ups, but live payments aren't set up yet." };
  return { skill: "grow", why: "The website is live, with sign-ups and live payments: bring more customers." };
}
