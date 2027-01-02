// Personal social accounts: they belong to a user, not to a company (Jan,
// 19 December 2026). A founder connects their own LinkedIn or X once, and it
// is there in every company they own or are in, also one they make or join
// later.
//
// - One rule, USABLE_SCOPES: an account is usable in a company when it is
//   the company's own, or the personal account of somebody in it now (the
//   owner or a member, members.ts). No choice per company or per person;
//   but who joined by auto-connect saw no page that says so: theirs only
//   after their yes (join-share.ts).
//   Each use reads it again (social.ts usableAccounts), so leaving a company
//   ends it there at once, also for a post scheduled days before. What
//   somebody may do with it there is their role's (tool-roles.ts), as with
//   the company's own.
// - Stored once: a social_account row (migration 0184) with company_id
//   "user:<user id>" and owner_kind "user". That scope is what its tokens
//   are sealed with, what its renewals lock and what its daily limit counts
//   by, so ten companies share one copy and one limit. used_in, only on the
//   row in hand, says which company uses it now: its files, its log.
// - The same account also connected as a company's own: that company uses its
//   own connection while it works and lists it once (onePerAccount).
// - Its comments and messages come into a company's inbox only where its
//   person shares them, per account and company (inbox-share.ts).
// - A person who leaves: their scheduled posts there are cancelled
//   (personalLeft); the account stays theirs. Disconnected, or their account
//   deleted: gone everywhere, its tokens revoked (social.ts).
//
// Who it is for, per network: a LinkedIn profile is always a person's; Pages
// and channels are always a company's; the rest the founder says (whose).
import type { AccountRow, SocialNetwork } from "./social";

const PERSONAL_PREFIX = "user:";
/** What a personal account's row has as company_id */
export const personalScope = (userId: string) => PERSONAL_PREFIX + userId;
/** The user of a personal scope, or null: a company's id */
export const userOfScope = (scope: string) => (scope.startsWith(PERSONAL_PREFIX) ? scope.slice(PERSONAL_PREFIX.length) : null);

/** The company an account is used in now (its files, its log); company_id is
 *  what its tokens and limits go by */
export const usedIn = (row: Pick<AccountRow, "company_id" | "used_in">) => row.used_in ?? row.company_id;

/** As SQL, for a company_member row m: this company still waits for their yes
 *  (socials_wait_at, migration 0222: join-share.ts). Before that migration
 *  the inner name finds no column and means the outer NULL: nobody waits. */
export const SOCIALS_WAIT = (m: string) =>
  `EXISTS (SELECT 1 FROM (SELECT NULL AS socials_wait_at) AS none WHERE EXISTS (SELECT 1 FROM company_member w WHERE w.company_id = ${m}.company_id AND w.user_id = ${m}.user_id AND socials_wait_at IS NOT NULL))`;

/** The rule, as SQL: the scopes (social_account.company_id) whose accounts
 *  company c (an expression) can use now: its own, and those of the people
 *  in it (not one whose yes it waits for). A company that is gone or in the
 *  trash has no people. */
export const USABLE_SCOPES = (c: string) =>
  `(SELECT ${c} UNION SELECT '${PERSONAL_PREFIX}' || pc.user_id FROM "company" pc JOIN "user" pu ON pu.id = pc.user_id WHERE pc.id = ${c}
    UNION SELECT '${PERSONAL_PREFIX}' || pm.user_id FROM company_member pm JOIN "company" pc ON pc.id = pm.company_id JOIN "user" pu ON pu.id = pm.user_id WHERE pm.company_id = ${c} AND NOT ${SOCIALS_WAIT("pm")})`;

/** Whose an account on a network can be: always the person's, always the
 *  company's, or theirs to say */
const PERSON_ONLY: readonly SocialNetwork[] = ["linkedin"];
const COMPANY_ONLY: readonly SocialNetwork[] = ["linkedin_page", "facebook", "gbp", "telegram", "discord"];
export const whose = (network: string): "person" | "company" | "either" => ((PERSON_ONLY as readonly string[]).includes(network) ? "person" : (COMPANY_ONLY as readonly string[]).includes(network) ? "company" : "either");

/** Said before somebody connects a personal account, and how it ends */
const sharedWith = (it: string) => `Every company you are in, now or later, can post from ${it} and use ${it} in full, and so can the other people in those companies. A company you joined through Claude can't until you share your accounts on its page.`;
export const SHARED_WITH = sharedWith("it");
/** The same about several (the step after an invite: strings/) */
export const ALL_SHARED_WITH = sharedWith("them");
export const SHARED_ENDS = "To stop: disconnect the account, or leave the company.";
/** Said before somebody joins a company (the invite's page and its emailed sign-in) */
export const JOIN_SHARES = (company: string) => `${company} can use the social accounts you connect to your account, and see when you're free or busy if you connect your calendar.`;

/** The companies a user owns or is in now */
export async function companiesOf(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT id FROM "company" WHERE user_id = ?1 UNION SELECT m.company_id FROM company_member m JOIN "company" c ON c.id = m.company_id WHERE m.user_id = ?1`)
    .bind(userId)
    .all<{ id: string }>();
  return (results || []).map((r) => r.id);
}

/** Which companies use an account with this scope now */
export const companiesUsing = async (db: D1Database, scope: string): Promise<string[]> => {
  const user = userOfScope(scope);
  return user ? companiesOf(db, user) : [scope];
};

// ---------- What was posted from a personal account (its owner's page) ----------

export interface PersonalPost {
  network: SocialNetwork;
  account_key: string;
  company_id: string;
  company: string | null;
  url: string;
  /** Its first words, or null (a video without a caption) */
  words: string | null;
  asked: string | null;
  approved: string | null;
  posted_at: string;
}

const userByEmail = `(SELECT id FROM "user" WHERE lower(email) = lower(?) LIMIT 1)`;

/** A post's first words, on one line */
const firstWords = (text: string | null | undefined) => [...String(text || "").replace(/\s+/g, " ").trim()].slice(0, 100).join("") || null;

/** A post that went out from a personal account. Never throws: it is out. */
export async function recordPersonalPost(
  db: D1Database,
  p: { scope: string; network: string; accountKey: string; companyId: string; cardId?: string | null; url: string; text?: string | null; askedBy?: string | null; approvedBy?: string | null }
): Promise<void> {
  const user = userOfScope(p.scope);
  if (!user) return;
  await db
    .prepare(
      `INSERT INTO social_personal_post (id, user_id, network, account_key, company_id, card_id, url, words, asked_by, approved_by, posted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${userByEmail}, ${userByEmail}, ?)`
    )
    .bind(crypto.randomUUID(), user, p.network, p.accountKey, p.companyId, p.cardId ?? null, p.url.slice(0, 500), firstWords(p.text), p.askedBy ?? "", p.approvedBy ?? "", new Date().toISOString())
    .run()
    .catch((e) => console.error("personal post not recorded", String((e as Error)?.message ?? e).slice(0, 160)));
}

/** Who approved a card, known only once its posts are out (company-do.ts) */
export async function personalPostApproved(db: D1Database, companyId: string, cardId: string, by: string | null | undefined): Promise<void> {
  if (!by) return;
  await db.prepare(`UPDATE social_personal_post SET approved_by = ${userByEmail} WHERE company_id = ? AND card_id = ? AND approved_by IS NULL`).bind(by, companyId, cardId).run().catch(() => {});
}

/** The newest posts from a user's personal accounts, in every company */
export async function personalPosts(db: D1Database, userId: string, limit = 50): Promise<PersonalPost[]> {
  const { results } = await db
    .prepare(
      `SELECT p.network, p.account_key, p.company_id, c.name AS company, p.url, p.words, a.email AS asked, b.email AS approved, p.posted_at
         FROM social_personal_post p LEFT JOIN "company" c ON c.id = p.company_id LEFT JOIN "user" a ON a.id = p.asked_by LEFT JOIN "user" b ON b.id = p.approved_by
        WHERE p.user_id = ? ORDER BY p.posted_at DESC LIMIT ?`
    )
    .bind(userId, limit)
    .all<PersonalPost>();
  return results || [];
}
