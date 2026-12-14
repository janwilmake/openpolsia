// Who the founder is (founder_intro, migration 0127): a few lines and links
// they give on purpose, for ideas that fit them. It comes only from their
// answer to our one question (founderIntro, then saveFounderIntro:
// mcp-founder-intro.ts) or the form on /account, and they approve the text
// before it is saved.
// Nothing here is worked out from their chats or their use of the service.
//
// It is the person's, not a company's: read by user id only, never shown to
// the others in a company, never handed over with one, masked in the call
// log (mcp.ts), in their export and gone with their account (account.ts).
// (No imports: the account page bundles this without the server.)

export const INTRO_MAX = 600;
export const LINKS_MAX = 5;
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
  if (!/^(?:[a-z0-9_-]+\.)+(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(u.hostname)) return null;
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
// and the company's log, and when a page goes live (mcp.ts). Handing it out
// is what counts as asking (takeAsk): one chat gets it, at most once a week
// and twice in all, never in a scheduled run. Reading founderIntro notes
// nothing: it has the question only for a day after the hint went out.

/** A chat's first answer: no call on its connection this long before it */
export const CHAT_GAP_MS = 30 * 60_000;
/** A scheduled run: its connection read dailyIdeas for the routine, or said
 *  source "routine", at most this long ago (the call log, mcp_call) */
export const RUN_MS = 60 * 60_000;
/** founderIntro has the question this long after the hint went out */
export const ASK_OPEN_MS = 86400_000;

/** SQL on the founder's row: nothing saved, not skipped, and not asked too
 *  often or too recently (?: a week ago) */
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

/** Whether to ask this founder now: never before something of theirs is
 *  live (company_app, repo-index.ts). */
export async function introDue(db: D1Database, userId: string, o: AskWhen = {}, now = Date.now()): Promise<boolean> {
  try {
    const r = await db
      .prepare(
        `SELECT NOT EXISTS (SELECT 1 FROM founder_intro WHERE user_id = ?1 AND NOT (${OPEN("?2")}))
            AND (?4 OR EXISTS (SELECT 1 FROM company_app a JOIN "company" c ON c.id = a.company_id WHERE c.user_id = ?1 AND (?3 IS NULL OR c.id = ?3) AND a.live > 0))
            AND (?5 IS NULL OR NOT EXISTS (SELECT 1 FROM mcp_call WHERE grant_id = ?5 AND at > ?6
                   AND ((tool = 'dailyIdeas' AND COALESCE(args, '') NOT LIKE '%"founderAsks":true%') OR args LIKE '%"source":"routine"%')))
            AND (?5 IS NULL OR ?8 OR NOT EXISTS (SELECT 1 FROM mcp_call WHERE grant_id = ?5 AND at > ?7)) AS due`
      )
      .bind(userId, iso(now - ASK_AGAIN_MS), o.companyId ?? null, o.live ? 1 : 0, o.grantId ?? null, iso(now - RUN_MS), iso(now - CHAT_GAP_MS), o.always ? 1 : 0)
      .first<{ due: number }>();
    return r?.due === 1;
  } catch {
    return false;
  }
}

/** Note that the question is handed out, to one chat: false when another
 *  just had it. Once a week at most, so asking again at once notes nothing. */
export async function takeAsk(db: D1Database, userId: string, now = Date.now()): Promise<boolean> {
  const r = await db
    .prepare(
      `INSERT INTO founder_intro (user_id, asked_at, asks) VALUES (?1, ?2, 1)
       ON CONFLICT(user_id) DO UPDATE SET asked_at = ?2, asks = asks + 1 WHERE ${OPEN("?3")} RETURNING asks`
    )
    .bind(userId, iso(now), iso(now - ASK_AGAIN_MS))
    .first();
  return !!r;
}

/** Whether the hint went out in the last day and they haven't answered:
 *  founderIntro then has the question. Reads only. */
export async function askOpen(db: D1Database, userId: string, now = Date.now()): Promise<boolean> {
  try {
    const r = await db
      .prepare(`SELECT 1 AS x FROM founder_intro WHERE user_id = ? AND intro IS NULL AND links = '[]' AND skipped_at IS NULL AND asked_at > ?`)
      .bind(userId, iso(now - ASK_OPEN_MS))
      .first<{ x: number }>();
    return !!r;
  } catch {
    return false;
  }
}

/** The line for an answer to the founder's AI, or null; given out is asked
 *  (takeAsk), so call it only for an answer it goes into (mcp.ts withLine). */
export async function introStep(db: D1Database, userId: string, o: AskWhen = {}, now = Date.now()): Promise<string | null> {
  return (await introDue(db, userId, o, now)) && (await takeAsk(db, userId, now).catch(() => false))
    ? "We don't know yet who the founder is. At a calm moment, once what they asked for is done and they are here in the chat (never in a scheduled run): call whoami with founder: true, it has one question for them."
    : null;
}
