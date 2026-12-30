// The admins' notes about one person (Jan, 24 Dec 2026), each an admin card
// (admin-card.ts), only to the admins (ADMIN_EMAILS), never to founders:
//
// - A new sign-up (signupNote, waitlist.ts waitlistTick): SETTLE_MS after
//   their first time on the interview or the waiting list's page, by the
//   15-minute cron, so it can say what they did there: name and Google's
//   picture, the links they gave, where they came from (signup_source:
//   referrer, search term, landing page, ref and utm, the way in;
//   "user".country), which
//   AI they tapped on the interview page (funnel_event interview_ai,
//   ai_missing, interview_connect: already one row per person and button,
//   first-run.ts), whether an AI is connected, a number they left. Its later
//   notes (links added after it, a first number after it) are the same card.
// - An AI connected (aiConnectedNote): each new connection (mcp_grant made by
//   the OAuth code exchange, a connection token, Claude's auto-connect;
//   mcp-oauth.ts, mcp-account.ts), once per grant; never our own accounts'
//   (ourEmails) or an eval or trial account's. Which AI, the first one of
//   theirs or another, their companies.
// - A founder researched (researchNote, admin.ts POST
//   /admin/api/onboarding/<id>): when the research is new or its finding or
//   next step changed; a re-post of the same, or of other fields only, sends
//   nothing. The photo, headline, business, niche, fit, finding, next, links.
//
// Each kind at most ADMIN_CARDS_PER_DAY a day (daily_cap); "AI connected"
// also at most AI_NOTES_PER_PERSON a day about one person. Names typed by
// others go in as one plain line (admin-card.ts plainLine). Nobody else's
// data: each card reads only its one person. Never throws.
import { plainLine, sendAdminCard, who, type AdminCard, type CardRow } from "./admin-card";
import { reserveDailyLimit } from "./caps";
import { BRANDS, brandOf } from "./brand";
import { notEvalUser } from "./evals";
import { ourEmails } from "./our-emails";
import { NO_SOURCE, entryOfUser, sourceName } from "./signup-source";
import type { Profile } from "./pages/admin-onboarding";
import type { Env } from "./types";

type NoteEnv = Pick<Env, "DB" | "ADMIN_EMAILS" | "RESEND_API_KEY">;
/** The look of the admins' notes: Firmkit's */
const LOOK = BRANDS.firmkit;
/** The day's limits (daily_cap kinds): the sign-up notes keep the waiting list's */
export const NOTE_CAPS = { signup: "waitlist_admin_note", ai: "admin_note_ai", research: "admin_note_research" } as const;
/** At most this many "AI connected" cards about one person a day, before
 *  the kind's own limit (connect, revoke, connect again: not 200 a day) */
export const AI_NOTES_PER_PERSON = 3;

interface Person {
  id: string;
  name: string | null;
  email: string | null;
  image: string | null;
  country: string | null;
  brand: string | null;
  createdAt: string | null;
}

const one = <T>(db: D1Database, sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).first<T>().catch(() => null);
const all = async <T>(db: D1Database, sql: string, ...args: unknown[]): Promise<T[]> => ((await db.prepare(sql).bind(...args).all<T>().catch(() => null))?.results ?? []) as T[];
const list = (json: string | null | undefined): string[] => {
  try {
    const v = JSON.parse(json || "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && /^https:\/\//.test(x)) : [];
  } catch {
    return [];
  }
};

async function personOf(db: D1Database, userId: string): Promise<Person | null> {
  return one<Person>(db, `SELECT id, name, email, image, country, brand, "createdAt" AS createdAt FROM "user" WHERE id = ? AND ${notEvalUser("id")}`, userId);
}
const cardPerson = (p: Person, picture?: string | null) => ({ id: p.id, name: p.name, email: p.email, picture: picture || (p.image && /^https:\/\//.test(p.image) ? p.image : null) });
const when = (iso: string | null | undefined) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : "");
const signedUp = (p: Person): CardRow => ({ label: "Signed up", value: [when(p.createdAt), brandOf(p.brand).siteDomain, p.country].filter(Boolean).join(" · ") });

const linksOf = async (db: D1Database, userId: string) => list((await one<{ links: string }>(db, `SELECT links FROM founder_intro WHERE user_id = ?`, userId))?.links);
async function companiesOf(db: D1Database, userId: string): Promise<string[]> {
  const rows = await all<{ name: string }>(
    db,
    `SELECT name FROM "company" WHERE user_id = ?1 UNION SELECT c.name FROM company_member m JOIN "company" c ON c.id = m.company_id WHERE m.user_id = ?1 LIMIT 10`,
    userId
  );
  return rows.map((r) => r.name);
}
async function aisOf(db: D1Database, userId: string): Promise<string[]> {
  return (await all<{ client_name: string }>(db, `SELECT client_name FROM mcp_grant WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at LIMIT 10`, userId)).map((r) => r.client_name);
}

/** The interview page's buttons, by what first-run.ts records */
const TAPS: Record<string, string> = {
  "interview_ai:claude": "Claude",
  "interview_ai:grok-bot": "Grok Bot",
  "ai_missing:chatgpt": "ChatGPT (before we were listed)",
  "interview_connect:claude": "Claude's connect button",
  "interview_connect:chatgpt": "ChatGPT (our listing)"
};
/** Which AI they tapped on the interview page, each with how often */
export async function tapsOf(db: D1Database, userId: string): Promise<string[]> {
  const rows = await all<{ kind: string; feature: string; hits: number }>(
    db,
    `SELECT kind, feature, hits FROM funnel_event WHERE user_id = ? AND kind IN ('interview_ai', 'ai_missing', 'interview_connect') ORDER BY first_at`,
    userId
  );
  return rows.flatMap((r) => {
    const name = TAPS[`${r.kind}:${r.feature}`];
    return name ? [Number(r.hits) > 1 ? `${name} ×${Number(r.hits)}` : name] : [];
  });
}

interface Source {
  referrer_host: string | null;
  search_term: string | null;
  landing_path: string | null;
  landing_host: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  mcp_client: string | null;
  ref: string | null;
}
/** Where they came from, in a few rows (signup_source); none kept: one row saying so */
function sourceRows(s: Source | null): CardRow[] {
  if (!s) return [{ label: "Came from", value: "not known (no first-visit cookie)" }];
  const from = s.referrer_host ? `${s.referrer_host} (${sourceName(s.referrer_host)})` : s.utm_source ? sourceName(null, s.utm_source) : s.mcp_client ? `the AI app ${s.mcp_client}` : NO_SOURCE;
  const rows: CardRow[] = [{ label: "Came from", value: [from, s.search_term ? `searched "${s.search_term}"` : ""].filter(Boolean).join(" · ") }];
  if (s.landing_path || s.landing_host) rows.push({ label: "Landed on", value: `${s.landing_host ?? ""}${s.landing_path ?? ""}` });
  const utm = [s.utm_source, s.utm_medium, s.utm_campaign].map((v) => v || "–").join(" / ");
  const campaign = [s.ref ? `ref ${s.ref}` : "", s.utm_source || s.utm_medium || s.utm_campaign ? `utm ${utm}` : ""].filter(Boolean).join(" · ");
  if (campaign) rows.push({ label: "Campaign", value: campaign });
  return rows;
}
const sourceOf = (db: D1Database, userId: string) =>
  one<Source>(db, `SELECT referrer_host, search_term, landing_path, landing_host, utm_source, utm_medium, utm_campaign, mcp_client, ref FROM signup_source WHERE user_id = ?`, userId);

/** The sign-up card: kind "New sign-up", or a later note's ("Added links") */
export async function signupCard(db: D1Database, userId: string, kind = "New sign-up"): Promise<AdminCard | null> {
  const p = await personOf(db, userId);
  if (!p) return null;
  const [links, source, entry, taps, ais, phone] = await Promise.all([
    linksOf(db, userId),
    sourceOf(db, userId),
    entryOfUser(db, userId),
    tapsOf(db, userId),
    aisOf(db, userId),
    one<{ phone: string | null }>(db, `SELECT phone FROM waitlist_contact WHERE user_id = ?`, userId)
  ]);
  return {
    brand: LOOK,
    kind,
    person: cardPerson(p),
    rows: [
      links.length ? { label: "Links", links } : { label: "Links", value: "none" },
      signedUp(p),
      { label: "Way in", value: entry ?? "unknown" },
      ...sourceRows(source),
      { label: "AI tapped", value: taps.join(", ") || "none yet" },
      { label: "AI connected", value: ais.join(", ") || "not yet" },
      ...(phone?.phone ? [{ label: "Phone", value: `${phone.phone} (recording OK)` }] : [])
    ]
  };
}
/** Sends the sign-up card (or a later note's); true when it went out */
export async function signupNote(env: NoteEnv, userId: string, kind?: string): Promise<boolean> {
  const card = await signupCard(env.DB, userId, kind).catch(() => null);
  // (never about our own accounts)
  if (!card || (await ourEmails(env).catch(() => [] as string[])).includes(String(card.person.email || "").toLowerCase())) return false;
  return sendAdminCard(env, NOTE_CAPS.signup, card);
}

/** A new connection (mcp_grant), once per grant: never our own accounts'. Never throws. */
export async function aiConnectedNote(env: NoteEnv, grantId: string): Promise<boolean> {
  try {
    const g = await one<{ user_id: string; client_name: string; created_at: string }>(env.DB, `SELECT user_id, client_name, created_at FROM mcp_grant WHERE id = ?`, grantId);
    if (!g) return false;
    const p = await personOf(env.DB, g.user_id);
    if (!p || (await ourEmails(env)).includes(String(p.email || "").toLowerCase())) return false;
    const [others, companies, links] = await Promise.all([
      all<{ client_name: string; revoked_at: string | null }>(env.DB, `SELECT client_name, revoked_at FROM mcp_grant WHERE user_id = ? AND id != ? ORDER BY created_at LIMIT 20`, g.user_id, grantId),
      companiesOf(env.DB, g.user_id),
      linksOf(env.DB, g.user_id)
    ]);
    const earlier = [...new Set(others.map((o) => o.client_name + (o.revoked_at ? " (revoked)" : "")))];
    const card: AdminCard = {
      brand: LOOK,
      kind: "An AI connected",
      person: cardPerson(p),
      rows: [
        { label: "AI", value: g.client_name },
        { label: "Connection", value: others.length ? `another one (they had ${others.length} before: ${earlier.join(", ")})` : "their first" },
        { label: "Companies", value: companies.join(", ") || "none yet" },
        signedUp(p),
        links.length ? { label: "Links", links } : { label: "Links", value: "none" }
      ]
    };
    if (!(await reserveDailyLimit(env.DB, `${NOTE_CAPS.ai}:${g.user_id}`, AI_NOTES_PER_PERSON).catch(() => false))) return false;
    return sendAdminCard(env, NOTE_CAPS.ai, card, `${plainLine(g.client_name, 60) || "An AI"} connected: ${who(card.person)}`);
  } catch (e) {
    console.error("ai connected note failed", String((e as Error)?.message || e).slice(0, 120));
    return false;
  }
}

/** The research is new, or what it found or the next step changed */
export const researchChanged = (before: Profile | null, now: Profile): boolean => !before || before.finding !== now.finding || before.next !== now.next;

/** The research card for one person. Never throws. */
export async function researchNote(env: NoteEnv, userId: string, profile: Profile, isNew: boolean): Promise<boolean> {
  try {
    const p = await personOf(env.DB, userId);
    if (!p) return false;
    const links = [...new Set([...profile.links, ...(await linksOf(env.DB, userId))])].slice(0, 8);
    const card: AdminCard = {
      brand: LOOK,
      kind: isNew ? "Researched" : "Research updated",
      person: cardPerson(p, profile.photo),
      rows: [
        { label: "Headline", value: profile.headline ?? "" },
        { label: "Business", value: profile.business ?? "" },
        { label: "Niche", value: profile.niche ?? "" },
        { label: "Fit", value: profile.fit ?? "" },
        links.length ? { label: "Links", links } : { label: "Links", value: "none" },
        signedUp(p)
      ],
      texts: [
        { label: "Found", text: profile.finding ?? "" },
        { label: "Next", text: profile.next ?? "" }
      ]
    };
    return sendAdminCard(env, NOTE_CAPS.research, card);
  } catch (e) {
    console.error("research note failed", String((e as Error)?.message || e).slice(0, 120));
    return false;
  }
}

