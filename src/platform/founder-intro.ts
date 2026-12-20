// Who the founder is (founder_intro, migration 0127): a few lines and links
// they give on purpose, for ideas that fit them. It comes only from their
// answer to our one question (founderIntro, then saveFounderIntro:
// mcp-founder-intro.ts) or the form on /account, and they approve the text
// before it is saved. Links also from the waiting list (waitlist.ts) and
// from the link createCompany gets with their answer to the first question
// (mcp-account.ts, onboarding.ts firstCompanyStep): added to theirs.
// Nothing here is worked out from their chats or their use of the service.
//
// It is the person's, not a company's: read by user id only, never shown to
// the others in a company, never handed over with one, masked in the call
// log (mcp.ts), in their export and gone with their account (account.ts).
// (No imports: the account page bundles this without the server.)

export const INTRO_MAX = 600;
/** Also those of the waiting list (waitlist.ts) */
export const LINKS_MAX = 30;
export const LINK_MAX = 300;
/** Their AI gets the question at most this often, this far apart */
export const ASKS_MAX = 2;
export const ASK_AGAIN_MS = 7 * 86400_000;

export interface FounderIntro {
  /** Their own words, "" when there are only links */
  text: string;
  /** https addresses */
  links: string[];
  updatedAt: string | null;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The text as it is kept: lines stay, control and direction characters go */
const cleanText = (v: string): string =>
  v
    .replace(/\r\n?/g, "\n")
    .replace(/[^\P{Cc}\n]|\p{Bidi_Control}/gu, " ")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/** A link to keep, or null: https only, a public name, no user name or
 *  port. "linkedin.com/in/ada" gets its https:// */
export function introLink(v: unknown): string | null {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s || s.length > LINK_MAX || /[\s\p{Cc}\p{Cf}<>"'`\\]/u.test(s)) return null;
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
  // An underscore only in front of the domain (my_name.tumblr.com): no
  // registered domain has one ("do_main.com" is a typo)
  if (!/^(?:[a-z0-9_-]+\.)*[a-z0-9-]+\.(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(u.hostname)) return null;
  return u.href.length <= LINK_MAX ? u.href : null;
}

/** What to save, checked; left out: null, what was saved stays. The errors
 *  never repeat the text (they are logged). */
export function introInput(v: { intro?: unknown; links?: unknown }): { intro: string | null; links: string[] | null } | { error: string } {
  if (v.intro !== undefined && v.intro !== null && typeof v.intro !== "string") return { error: "intro: text." };
  const intro = typeof v.intro === "string" ? cleanText(v.intro) : null;
  if (intro && intro.length > INTRO_MAX) return { error: `intro: at most ${INTRO_MAX} characters (this has ${intro.length}).` };
  let links: string[] | null = null;
  if (v.links !== undefined && v.links !== null) {
    if (!Array.isArray(v.links)) return { error: "links: a list of https addresses." };
    if (v.links.length > LINKS_MAX) return { error: `links: at most ${LINKS_MAX}.` };
    const ok = v.links.map(introLink);
    const bad = ok.findIndex((l) => l === null);
    if (bad >= 0) return { error: `links: number ${bad + 1} isn't a public https address.` };
    links = [...new Set(ok as string[])];
  }
  if (!intro && !links?.length) return { error: "Nothing to save: give a few lines or a link." };
  return { intro, links };
}

/** The founder's intro, or null (none, or it can't be read now). Their
 *  words are data: introForAI (mcp-founder-intro.ts) marks them for an AI. */
export async function introOf(db: D1Database, userId: string): Promise<FounderIntro | null> {
  const r = await db
    .prepare(`SELECT intro, links, updated_at FROM founder_intro WHERE user_id = ?`)
    .bind(userId)
    .first<{ intro: string | null; links: string; updated_at: string | null }>()
    .catch((e) => (console.error("founder intro not read", String(e).slice(0, 120)), null));
  if (!r) return null;
  let links: string[] = [];
  try {
    links = (JSON.parse(r.links) as unknown[]).map(introLink).filter((l): l is string => !!l);
  } catch {}
  const text = r.intro ?? "";
  return text || links.length ? { text, links, updatedAt: r.updated_at } : null;
}

/** Save what they approved (introInput checked it) */
export async function saveIntro(db: D1Database, userId: string, v: { intro: string | null; links: string[] | null }, now = Date.now()): Promise<void> {
  await db
    .prepare(
      `INSERT INTO founder_intro (user_id, intro, links, updated_at) VALUES (?1, ?2, COALESCE(?3, '[]'), ?4)
       ON CONFLICT(user_id) DO UPDATE SET intro = COALESCE(?2, intro), links = COALESCE(?3, links), updated_at = ?4, skipped_at = NULL`
    )
    .bind(userId, v.intro, v.links && JSON.stringify(v.links), iso(now))
    .run();
}

/** They don't want one: never asked again (what is saved stays) */
export async function skipIntro(db: D1Database, userId: string, now = Date.now()): Promise<void> {
  await db.prepare(`INSERT INTO founder_intro (user_id, skipped_at) VALUES (?1, ?2) ON CONFLICT(user_id) DO UPDATE SET skipped_at = ?2`).bind(userId, iso(now)).run();
}

/** Delete on /account: the text and links go, and nobody asks again */
export async function deleteIntro(db: D1Database, userId: string, now = Date.now()): Promise<void> {
  await db
    .prepare(
      `INSERT INTO founder_intro (user_id, skipped_at) VALUES (?1, ?2)
       ON CONFLICT(user_id) DO UPDATE SET intro = NULL, links = '[]', updated_at = NULL, skipped_at = ?2`
    )
    .bind(userId, iso(now))
    .run();
}

// ---------- Asking, at most twice ----------
// The hint (introStep) goes to the founder's own AI with the first answer
// of a chat once something of theirs is live, with whoami, companyOverview
// and the company's log, and when a page goes live (mcp.ts): to one chat,
// at most once a week (asked_at), never in a scheduled run. The ask itself
// counts (asks + 1, twice in all) only when that chat opens the question:
// whoami founder: true within a day of the hint, once per hint (openAsk,
// opened_at). An agent that only reads, or gets the hint and never opens
// it, uses up nothing.

/** A chat's first answer: no call on its connection this long before it */
export const CHAT_GAP_MS = 30 * 60_000;
/** A scheduled run: its connection said it is one (markRun) at most this long ago */
export const RUN_MS = 60 * 60_000;
/** The question can be opened this long after the hint went out */
export const ASK_OPEN_MS = 86400_000;

/** SQL on the founder's row: nothing saved, not skipped, not asked twice,
 *  and no hint in the last week (?: a week ago) */
const OPEN = (weekAgo: string) => `intro IS NULL AND links = '[]' AND skipped_at IS NULL AND asks < ${ASKS_MAX} AND COALESCE(asked_at, '') <= ${weekAgo}`;

export interface AskWhen {
  /** Only something live in this company counts */
  companyId?: string;
  /** It went live just now (the row may not be there yet) */
  live?: boolean;
  /** The connection of this call: never in a scheduled run on it, and
   *  only on a chat's first answer unless always */
  grantId?: string;
  /** whoami, companyOverview, the log, a page going live: any answer of a chat */
  always?: boolean;
}

// Per isolate: founders not to ask until then (ms), so most calls of the
// owner's AI read nothing: Infinity once closed for good (saved, skipped,
// asked twice: none of these opens again), else a week after the hint.
const QUIET_MAX = 10_000;
const quiet = new Map<string, number>();
const quietUntil = (userId: string, until: number) => {
  if (quiet.size >= QUIET_MAX) quiet.clear();
  quiet.set(userId, until);
};
/** Tests: forget what this isolate knows */
export const forgetQuiet = () => quiet.clear();

/** Whether to hint this founder now: never before something of theirs is
 *  live (company_app, repo-index.ts). */
export async function introDue(db: D1Database, userId: string, o: AskWhen = {}, now = Date.now()): Promise<boolean> {
  if ((quiet.get(userId) ?? 0) > now) return false;
  try {
    const r = await db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM founder_intro WHERE user_id = ?1 AND (intro IS NOT NULL OR links != '[]' OR skipped_at IS NOT NULL OR asks >= ${ASKS_MAX})) AS closed,
                (SELECT asked_at FROM founder_intro WHERE user_id = ?1) AS asked_at,
                (?4 OR EXISTS (SELECT 1 FROM company_app a JOIN "company" c ON c.id = a.company_id WHERE c.user_id = ?1 AND (?3 IS NULL OR c.id = ?3) AND a.live > 0)) AS live,
                (?5 IS NULL OR COALESCE((SELECT run_at FROM mcp_grant WHERE id = ?5), '') <= ?6) AS not_run,
                (?5 IS NULL OR ?8 OR NOT EXISTS (SELECT 1 FROM mcp_call WHERE grant_id = ?5 AND at > ?7)) AS first`
      )
      .bind(userId, iso(now - ASK_AGAIN_MS), o.companyId ?? null, o.live ? 1 : 0, o.grantId ?? null, iso(now - RUN_MS), iso(now - CHAT_GAP_MS), o.always ? 1 : 0)
      .first<{ closed: number; asked_at: string | null; live: number; not_run: number; first: number }>();
    if (!r) return false;
    if (r.closed) return quietUntil(userId, Infinity), false;
    const next = r.asked_at ? Date.parse(r.asked_at) + ASK_AGAIN_MS : 0;
    if (next > now) return quietUntil(userId, next), false;
    return r.live === 1 && r.not_run === 1 && r.first === 1;
  } catch {
    return false;
  }
}

/** Note that the hint is handed out, to one chat: false when another just
 *  had it (once a week). Not an ask yet: openAsk counts that. */
export async function takeHint(db: D1Database, userId: string, now = Date.now()): Promise<boolean> {
  const r = await db
    .prepare(
      `INSERT INTO founder_intro (user_id, asked_at, asks) VALUES (?1, ?2, 0)
       ON CONFLICT(user_id) DO UPDATE SET asked_at = ?2 WHERE ${OPEN("?3")} RETURNING asks`
    )
    .bind(userId, iso(now), iso(now - ASK_AGAIN_MS))
    .first();
  if (r) quietUntil(userId, now + ASK_AGAIN_MS);
  return !!r;
}

/** whoami founder: true: "open" when this call opens the question the hint
 *  announced (within a day, once per hint, atomically: one chat asks; the
 *  ask counts now), "opened" when another call did already, else null. */
export async function openAsk(db: D1Database, userId: string, now = Date.now()): Promise<"open" | "opened" | null> {
  try {
    const fresh = `intro IS NULL AND links = '[]' AND skipped_at IS NULL AND asked_at > ?2`;
    const r = await db
      .prepare(`UPDATE founder_intro SET asks = asks + 1, opened_at = ?3 WHERE user_id = ?1 AND ${fresh} AND asks < ${ASKS_MAX} AND (opened_at IS NULL OR opened_at < asked_at) RETURNING asks`)
      .bind(userId, iso(now - ASK_OPEN_MS), iso(now))
      .first();
    if (r) return "open";
    const o = await db.prepare(`SELECT 1 AS x FROM founder_intro WHERE user_id = ?1 AND ${fresh} AND opened_at >= asked_at`).bind(userId, iso(now - ASK_OPEN_MS)).first();
    return o ? "opened" : null;
  } catch {
    return null;
  }
}

/** This connection's call says it is a scheduled run (dailyIdeas for the
 *  routine, or source "routine"): no hint on it for RUN_MS. Never fails */
export async function markRun(db: D1Database, grantId: string, now = Date.now()): Promise<void> {
  await db.prepare(`UPDATE mcp_grant SET run_at = ? WHERE id = ?`).bind(iso(now), grantId).run().catch(() => {});
}

/** Whether this connection said, at most RUN_MS ago, that it runs a
 *  scheduled task (markRun); false when it can't be read */
export async function inRun(db: D1Database, grantId: string, now = Date.now()): Promise<boolean> {
  const r = await db.prepare(`SELECT run_at FROM mcp_grant WHERE id = ?`).bind(grantId).first<{ run_at: string | null }>().catch(() => null);
  return !!r?.run_at && r.run_at > iso(now - RUN_MS);
}

/** Whether a call's arguments say it is a scheduled run: dailyIdeas without
 *  founderAsks (true, or "true" as text), or source "routine" */
export function isRunCall(tool: string, ...args: unknown[]): boolean {
  const of = (a: unknown, k: string) => (a && typeof a === "object" ? (a as Record<string, unknown>)[k] : undefined);
  if (args.some((a) => of(a, "source") === "routine")) return true;
  return tool === "dailyIdeas" && !args.some((a) => of(a, "founderAsks") === true || of(a, "founderAsks") === "true");
}

/** The line for an answer to the founder's AI, or null; handing it out is
 *  noted (takeHint), so call it only for an answer it goes into (mcp.ts withLine). */
export async function introStep(db: D1Database, userId: string, o: AskWhen = {}, now = Date.now()): Promise<string | null> {
  return (await introDue(db, userId, o, now)) && (await takeHint(db, userId, now).catch(() => false))
    ? "We don't know yet who the founder is. At a calm moment, once what they asked for is done and they are here in the chat (never in a scheduled run): call whoami with founder: true, it has one question for them."
    : null;
}
