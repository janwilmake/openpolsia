// The website or social field (pages/join.ts), then the sign-in page, then:
// - from the home page (its hidden field to=interview, 19 Dec 2026): the
//   interview with their own AI (first-run.ts), which keeps the address the
//   same way (takeGiven) and puts it in the first message;
// - from a door page: the waiting list's thank-you page. No AI to connect
//   yet: Jan onboards those one by one, on a call. The rest here is about it.
//
// POST /waitlist (a plain form, no script needed; same origin only,
// worker.ts isCrossSiteWrite): the address is checked and kept in this
// browser only (WAITLIST_COOKIE: HttpOnly, SameSite=Lax, __Host- on https,
// a day), never in a link, then the sign-in page (sign-in.ts: Google,
// Microsoft or an emailed link, with its own limits; it makes the account
// as for anyone). /waitlist/thanks, signed in, puts the address in their
// founder intro's links (founder-intro.ts: shown on /account, theirs to
// change or delete, in their export, gone with the account) when they have
// none yet (the first one stays), ends the cookie and says they're on the
// list (and, for a new account, Jan's welcome and the admins' note: below).
// An emailed link opened in another browser has no cookie: the thank-you
// page, no address.
//
// Who is waiting (standing): someone signed in without a company of their
// own, a team, a connected AI or an open invite to their address. All of
// them, however they signed in:
// - the first sign-in of a new account without a place of its own to go
//   (next is /dashboard) lands on the thank-you page (sign-in.ts firstStop);
//   an OAuth consent, an invite, a takeover, a payer's or a domain's page
//   goes on where it went;
// - /dashboard shows them the same block (waitlistBlock) instead of "Get
//   started"; /start still gives them its steps (start-flow.ts). With a
//   company, a team or an AI the dashboard is as it was.
// - with an open invite (to a team, or to take a company over) the
//   dashboard shows that instead (an admin's or the owner's opens only by
//   the link in their mailbox): never on the list, no welcome, no note;
// - who came by an emailed link on the way to a page of their own, an AI
//   app's consent first of all (own in its address, sign-in.ts), reads
//   there to go back to it, once; nothing of the list.
// env.WAITLIST "off" ends this: new people go through /start again.
//
// The block: the links they gave with a remove on each, one field to add
// more (several at once: parseLinks), and the call block. POST
// /waitlist/links (signed in, same origin, a plain form), at most LINKS_MAX
// of LINK_MAX characters, one address once (linkKey). Typed by strangers:
// never fetched here, escaped wherever they show, rel="noopener nofollow ugc".
//
// An emailed sign-in link (sign-in.ts) asked for on the way to the
// thank-you page carries the address (and this browser's first visit) on
// the server, so the link works in another browser or on another device:
// a row in Better Auth's "verification" table next to the link's own,
// "waitlist:" + SHA-256 of the link's token, gone with the link (15
// minutes) or once used. Never in the link itself. Used, it does what the
// cookie does (keepFromLink).
//
// Jan's personal touch (waitlist_contact, migration 0151):
// - The thank-you page asks for a phone number so Jan can call (POST
//   /waitlist/phone, signed in, same origin; checked loosely by
//   waitlistPhone), only with the box ticked that the call may be recorded
//   (kept with the number: when, and the box's text as they saw it), or
//   offers a time on /call. /waitlist/call is the same block at a stable
//   address (sign-in first), for Jan's welcome email. At most
//   PHONE_CHANGES_PER_DAY numbers a person a day. The number is shown to the
//   admins only (GET /admin/api/waitlist, admin.ts) and in the person's own
//   export; gone with the account.
// - Once per account, on the first time an account made within
//   WELCOME_NEW_MS sees the block (either page): a plain email from Jan
//   (jan@<the brand's mail domain>, replies to WELCOME_REPLY_TO). Always by
//   the 15-minute cron (waitlistTick), SETTLE_MS later at the soonest: it
//   names their first link, or asks for one, so it waits for what they add
//   there. One mail however often it is tried (an idempotency key, the same
//   text); only sent ones count in the day's cap; a try that failed or was
//   cut off is tried again after WELCOME_AGAIN_MS, then the owner hears it.
//   And a note to the admins (ADMIN_EMAILS; admin-notes.ts signupNote, a
//   card in our look): by the same cron, SETTLE_MS after that first time
//   (notified_at) too, so it can say which AI they tapped on the interview
//   page, the links they added and a number they left (24 Dec 2026, Jan:
//   at once it could say none of that); once (signup_noted_at, migration
//   0200). After it: one with their first phone number, and one when their
//   first link came after it (migration 0163: SETTLE_MS later, with all of
//   them, once); a number left before it is in it. The admins' notes stop
//   at admin-card.ts ADMIN_CARDS_PER_DAY (the list still has everyone).
//
// In the admins' list: everyone waiting who saw the block or gave a link.
// The form (pages/join.ts), what it takes besides an address:
// - "@name": that Instagram (instagramOf);
// - an email address: refused, never a link, never kept or logged; the page
//   again, red: "We need a website or social, no email" (no way on with it).
// With Accept: application/json (the page's script, before it opens the
// sign-in window) the same answers as JSON: ok (the cookie is set), go
// (signed in already), email, or error. Counted per day without an address
// or a person (start_count, step "field"; GET /admin/api/waitlist field).
//
// A hidden field people leave empty (WAITLIST_HONEYPOT): filled, back
// home, nothing kept. Someone already in (a company, an AI connected) goes to
// the dashboard, nothing written. Opened inside an app (Instagram, X ...),
// the address goes along to the phone's own browser (start-flow.ts
// carryToBrowser). The address is never logged.
import { introLink, LINK_MAX, LINKS_MAX } from "./founder-intro";
import { capDay, releaseDailyAmount, reserveDailyLimit } from "./caps";
import { alertOwner } from "./owner-alert";
import { signupNote } from "./admin-notes";
import { WELCOME_REPLY_TO } from "./connect-welcome";
import { platformEmailOutcome } from "../capabilities/email/mail";
import type { Brand } from "./brand";
import type { Look } from "./email-layout";
import { sha256Hex } from "./encode";
import { readFirstTouch, type FirstTouch } from "./signup-source";
import { countField, countPressed, fromOurPage, sourceOfNewAccount } from "./start-flow";
import { EMAIL_TYPED } from "./email-typed";
import { brandOf, brandOfHost } from "./brand";
import type { Auth } from "./auth";
import { waitlistThanksHTML, type LandingForm, type WaitlistView } from "./pages/landing";
import { SIGN_IN_PATH } from "./sign-in";
import { DEFAULT_LANG, fill, isLang, langOf, langTag, stringsOf, type Lang } from "./strings";
import { planCodeFor } from "./plan-code";
import { waitlistOn, type Env } from "./types";

export const WAITLIST_PATH = "/waitlist";
export const WAITLIST_THANKS_PATH = "/waitlist/thanks";
export const WAITLIST_PHONE_PATH = "/waitlist/phone";
/** Add and remove links (waitlistBlock) */
export const WAITLIST_LINKS_PATH = "/waitlist/links";
/** The call block at a stable address, linked from Jan's welcome */
export const WAITLIST_CALL_PATH = "/waitlist/call";
/** Jan's welcome goes only to an account made this recently */
export const WELCOME_NEW_MS = 86400_000;
/** At most this many welcomes a day */
const WELCOME_PER_DAY = 300;
/** After each try that didn't send it: how long until the next; after the last: none */
const WELCOME_AGAIN_MS = [30 * 60_000, 2 * 3600_000, 8 * 3600_000];
const WELCOME_TRIES = WELCOME_AGAIN_MS.length + 1;
/** How old an account may be for its tries */
const WELCOME_WITHIN_MS = 2 * WELCOME_NEW_MS;
/** No account made before this ever gets the welcome or makes a note here,
 *  whatever else is so: they had a mail of their own, or none. Not before
 *  the deploy of this version */
export const WELCOME_FROM = "2026-12-16T12:00:00Z";
/** At most this many numbers one person leaves a day */
export const PHONE_CHANGES_PER_DAY = 5;

const WELCOME_CAP = "waitlist_welcome_email";

/** How long someone gets to add their links before the mail that names them */
export const SETTLE_MS = 10 * 60_000;

/** A note to the admins about them (admin-notes.ts: a card, within
 *  ADMIN_CARDS_PER_DAY; past it, skipped). kind: what it is about */
const noteAdmins = (env: WaitlistEnv, userId: string, kind?: string) => signupNote(env, userId, kind).catch(() => false);
/** The hidden field people leave empty (a name no autofill knows) */
export const WAITLIST_HONEYPOT = "op_hp";
const COOKIE_DAYS = 1;
const cookieName = (url: URL) => (url.protocol === "https:" ? "__Host-op_waitlist" : "op_waitlist");
/** Before an address that came from an app's browser by a code
 *  (start-flow.ts openCarried): anyone can make one, so it only fills an empty list */
const CARRIED = "~";
const cookie = (url: URL, value: string, maxAge: number) => `${cookieName(url)}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}`;

/** What was typed in the field, as meant: without zero-width characters
 *  (pasted from apps), a full-width ＠ as @, and no dot at the end
 *  ("example.com.") */
export const typedLink = (raw: unknown): string =>
  typeof raw === "string" ? raw.replace(/[\u200B-\u200D\u2060\uFEFF]/g, "").replace(/\uFF20/g, "@").trim().replace(/\.+$/, "") : "";

/** A website or a social profile as https://, or null. A bare domain
 *  (example.com), x.com/name, instagram.com/name, linkedin.com/in/name,
 *  tiktok.com/@name; http:// becomes https://; @name is instagram.com/name. */
export function waitlistUrl(raw: unknown): string | null {
  const s = typedLink(raw).replace(/^http:\/\//i, "https://");
  return s && s.length <= LINK_MAX ? introLink(instagramOf(s) ?? s) : null;
}

/** "@name" as most people mean it: on Instagram, by its own rules for a name
 *  (letters, digits, _ and ., at most 30, no . at an end or twice). Else null */
function instagramOf(s: string): string | null {
  const name = s.match(/^@([a-z0-9_](?:[a-z0-9_.]{0,28}[a-z0-9_])?)$/i)?.[1];
  return name && !name.includes("..") ? `https://instagram.com/${name}` : null;
}

/** The cookie that keeps a checked address in this browser (also set again
 *  in the phone's own browser after an app's: start-flow.ts openCarried) */
export const waitlistCookie = (url: URL, link: string, carried = false): string => cookie(url, (carried ? CARRIED : "") + link, COOKIE_DAYS * 86400);

/** The address this browser gave, checked again (the cookie comes from the browser) */
export const waitlistGiven = (request: Request, url: URL): string | null => given(request, url)?.link ?? null;
function given(request: Request, url: URL): { link: string; carried: boolean } | null {
  const raw = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${cookieName(url)}=([^;]{1,1000})`))?.[1];
  if (!raw) return null;
  try {
    const v = decodeURIComponent(raw);
    const carried = v.startsWith(CARRIED);
    const link = waitlistUrl(carried ? v.slice(CARRIED.length) : v);
    return link ? { link, carried } : null;
  } catch {
    return null;
  }
}

/** What makes two addresses one: without www, http(s) or a last slash */
export const linkKey = (link: string): string => {
  const u = new URL(link);
  return u.hostname.replace(/^www\./, "") + u.pathname.replace(/\/+$/, "") + u.search + u.hash;
};

/** One or more addresses typed or pasted at once, with spaces, commas,
 *  semicolons or new lines between them; a comma inside one (a map) stays.
 *  bad: what isn't an address, as typed. Each checked as the home page's. */
export function parseLinks(raw: string): { links: string[]; bad: string[] } {
  const parts = raw
    .slice(0, LINKS_MAX * (LINK_MAX + 2))
    .split(/\s+|[,;](?=\s|$|https?:\/\/|(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/?#,;\s]|$))/i)
    .map((p) => p.replace(/^[,;]+|[,;]+$/g, ""))
    .filter(Boolean);
  const links = new Map<string, string>();
  const bad: string[] = [];
  for (const p of parts) {
    const link = waitlistUrl(p);
    if (!link) bad.push(p);
    else if (!links.has(linkKey(link))) links.set(linkKey(link), link);
  }
  return { links: [...links.values()], bad };
}

/** A phone number to call, or null. Loose: spaces, dashes, dots, slashes
 *  and brackets go; 6 to 15 digits, with "+" (or "00") for a country code. */
export function waitlistPhone(raw: unknown): string | null {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s || s.length > 30) return null;
  const intl = /^(\+|00)/.test(s);
  const digits = s.replace(/^(\+|00)/, "").replace(/[\s().\-/]/g, "");
  return /^\d{6,15}$/.test(digits) ? (intl ? "+" : "") + digits : null;
}

/** The interview after sign-in (first-run.ts FIRST_RUN_PATH; not imported: first-run.ts imports this) */
const INTERVIEW_PATH = "/start/interview";
/** Where the address given before signing in goes along: the thank-you page
 *  (a door page's form) or the interview (the home page's) */
export const takesLink = (next: string): boolean => next === WAITLIST_THANKS_PATH || next === INTERVIEW_PATH;

/** Jan's welcome email: plain text, in his words (approved 15 Dec 2026; the
 *  interview's line added 18 Dec 2026), in their language (strings welcome).
 *  name: the account's; only a plain first name is used. link: what they
 *  typed, named but never called theirs (it can be anything). Without one it
 *  asks for one, on the page that has the field and the number */
export function janWelcome(brand: Brand, name: string | null | undefined, link: string | null, lang: Lang = DEFAULT_LANG): { subject: string; text: string; personal: true; look: Look } {
  const t = stringsOf(lang).welcome;
  const first = String(name || "").trim().split(/\s+/)[0] || "";
  const at: Record<string, string> = {
    call: `https://${brand.siteDomain}/call`,
    number: `https://${brand.siteDomain}${WAITLIST_CALL_PATH}`,
    interview: `https://${brand.siteDomain}${INTERVIEW_PATH}`
  };
  const links: NonNullable<Look["links"]> = [];
  // [words] ... {address}: the words are the link to it
  const line = (s: string) => {
    for (const [, words, key] of s.matchAll(/\[([^\]]+)\][^{]*\{(\w+)\}/g)) links.push({ url: at[key], words });
    return fill(s.replace(/\[([^\]]+)\]/g, "$1"), at);
  };
  return {
    subject: t.subject,
    personal: true,
    text: [
      /^\p{L}[\p{L}'-]{0,29}$/u.test(first) ? fill(t.hey, { name: first }) : t.heyNoName,
      fill(link ? t.signedUpLink : t.signedUp, { brand: brand.name, link: (link ?? "").replace(/^https:\/\//, "").replace(/\/$/, "") }),
      ...(link ? [`${t.curious} ${line(t.call)}`] : [`${t.curious} ${line(t.askLink)}`, line(t.call)]),
      line(t.interview),
      `${t.bye}\nJan\n`
    ].join("\n\n"),
    look: { lang: langTag(lang), links }
  };
}

const escHtml = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const listOf = (json: string | null | undefined): string[] => {
  try {
    return (JSON.parse(json || "[]") as unknown[]).filter((l): l is string => typeof l === "string");
  } catch {
    return [];
  }
};
/** The address this browser gave, kept with the account (first-run.ts, as
 *  the thank-you page does): the cookie that ends it, or none was given.
 *  keep: false for someone already in: only the cookie ends */
export async function takeGiven(request: Request, env: Pick<Env, "DB">, url: URL, userId: string, keep = true): Promise<string | null> {
  const link = given(request, url);
  if (!link) return null;
  // Not saved now: the cookie stays, so a reload tries again
  if (keep && !(await addLinks(env.DB, userId, [link.link], link.carried)).ok) return null;
  return cookie(url, "", 0);
}

/** Their links, the first one given first; a failed read: none */
export async function linksOf(db: D1Database, userId: string): Promise<string[]> {
  return listOf((await db.prepare(`SELECT links FROM founder_intro WHERE user_id = ?`).bind(userId).first<{ links: string }>().catch(() => null))?.links);
}

/** Their list changed by `change` (null: as it is): written only over the
 *  list it was made from, so two tabs never lose each other's; false: not
 *  saved. first: it was empty and isn't now */
async function changeLinks(db: D1Database, userId: string, change: (links: string[]) => string[] | null): Promise<{ first: boolean } | false> {
  try {
    for (let i = 0; i < 5; i++) {
      const was = (await db.prepare(`SELECT links FROM founder_intro WHERE user_id = ?`).bind(userId).first<{ links: string }>())?.links ?? "[]";
      const links = listOf(was);
      const now = change(links);
      if (!now) return { first: false };
      const r = await db
        .prepare(
          `INSERT INTO founder_intro (user_id, links, updated_at) VALUES (?1, ?2, ?3)
           ON CONFLICT(user_id) DO UPDATE SET links = excluded.links, updated_at = excluded.updated_at WHERE founder_intro.links = ?4`
        )
        .bind(userId, JSON.stringify(now), new Date().toISOString(), was)
        .run();
      if (r.meta?.changes) return { first: !links.length && !!now.length };
    }
  } catch (e) {
    console.error("waitlist links not stored", String((e as Error)?.message || e).slice(0, 120));
  }
  return false;
}

/** What was given in the home page's website field, per day sums of the last
 *  `days`: go (a link), handle (of those, "@name"), email (an email address
 *  and GO), then email-link (a link after it) or email-signin (a sign-in
 *  link asked for with it); asked: a link given on the same field after
 *  signing in, before the interview (first-run.ts); the rest left */
export async function fieldCounts(db: D1Database, days = 30, now = Date.now()): Promise<Record<string, number>> {
  const out: Record<string, number> = { go: 0, handle: 0, email: 0, "email-link": 0, "email-signin": 0, asked: 0 };
  const { results } = await db.prepare(`SELECT detail, SUM(n) AS n FROM start_count WHERE step = 'field' AND day > ? GROUP BY detail`).bind(new Date(now - days * 86400_000).toISOString().slice(0, 10)).all<{ detail: string; n: number }>();
  for (const r of results ?? []) if (r.detail in out) out[r.detail] = Number(r.n);
  return out;
}

/** Links added behind the ones there are, each address once, up to
 *  LINKS_MAX. full: some didn't fit. onlyEmpty: only as the first ones. A
 *  first link after the admins' note: one more note is due (waitlistTick).
 *  Also the link createCompany gets with a first answer (mcp-account.ts) */
export async function addLinks(db: D1Database, userId: string, links: string[], onlyEmpty = false): Promise<{ ok: boolean; full: string[] }> {
  let full: string[] = [];
  const r = await changeLinks(db, userId, (was) => {
    full = [];
    if (onlyEmpty && was.length) return null;
    const keys = new Set(was.map(linkKey));
    const now = [...was];
    for (const l of links) {
      if (keys.has(linkKey(l))) continue;
      if (now.length >= LINKS_MAX) full.push(l);
      else keys.add(linkKey(l)), now.push(l);
    }
    return now.length > was.length ? now : null;
  });
  if (r && r.first) {
    await db
      .prepare(`UPDATE waitlist_contact SET links_at = ? WHERE user_id = ? AND signup_noted_at IS NOT NULL AND links_at IS NULL AND links_noted_at IS NULL`)
      .bind(new Date().toISOString(), userId)
      .run()
      .catch((e) => console.error("waitlist links note not due", String((e as Error)?.message || e).slice(0, 120)));
  }
  return { ok: !!r, full };
}

/** The admins have these links now: no note about them later */
const linksNoted = (db: D1Database, userId: string, at: string) =>
  db.prepare(`UPDATE waitlist_contact SET links_noted_at = ? WHERE user_id = ? AND links_noted_at IS NULL`).bind(at, userId).run().catch(() => {});

/** Claims the admins' note about them, once (its time: the welcome and the
 *  note wait from it); true when this call did */
async function claimNote(db: D1Database, userId: string, at: string): Promise<boolean> {
  const r = await db
    .prepare(`INSERT INTO waitlist_contact (user_id, notified_at) VALUES (?1, ?2) ON CONFLICT(user_id) DO UPDATE SET notified_at = excluded.notified_at WHERE waitlist_contact.notified_at IS NULL RETURNING user_id`)
    .bind(userId, at)
    .first()
    .catch((e) => (console.error("waitlist contact not claimed", String((e as Error)?.message || e).slice(0, 120)), null));
  return !!r;
}

type WaitlistEnv = Pick<Env, "DB" | "RESEND_API_KEY" | "ADMIN_EMAILS">;
type WaitlistUser = { id: string; email: string; name?: string | null; createdAt: Date | string };

/** Someone waiting sees the block (the thank-you page or the dashboard):
 *  in the admins' list from now on, also without a link; for a new account
 *  the note, and from it the welcome (noteNewSignup). lang: the page's, kept
 *  as the account's for our emails (plan_mail_code). Never throws. */
export async function seenWaiting(env: WaitlistEnv, user: WaitlistUser, brand: Brand, now = Date.now(), lang?: Lang): Promise<void> {
  await env.DB.prepare(`INSERT INTO waitlist_contact (user_id) VALUES (?) ON CONFLICT(user_id) DO NOTHING`).bind(user.id).run().catch(() => {});
  if (lang) await planCodeFor(env.DB, user.id, lang);
  await noteNewSignup(env, user, brand, now);
}

/** A new account's first time there, once per account: its time
 *  (notified_at) is what the welcome and the admins' note wait from
 *  (waitlistTick). Never throws. */
export async function noteNewSignup(env: WaitlistEnv, user: WaitlistUser, _brand: Brand, now = Date.now()): Promise<void> {
  const made = new Date(user.createdAt).getTime();
  if (!(now - made <= WELCOME_NEW_MS) || made < Date.parse(WELCOME_FROM)) return;
  await claimNote(env.DB, user.id, new Date(now).toISOString());
}

/** The admins' notes about new sign-ups that are due: SETTLE_MS after their
 *  first time there, each once (claimed first). Their links are in it, so
 *  no note about those later. Before migration 0200: none, the rest goes on. */
async function signupNotes(env: WaitlistEnv, now: number): Promise<number> {
  const at = new Date(now).toISOString();
  const ago = (ms: number) => new Date(now - ms).toISOString();
  let n = 0;
  try {
    const { results } = await env.DB.prepare(
      `SELECT w.user_id AS id FROM waitlist_contact w JOIN "user" u ON u.id = w.user_id
        WHERE w.signup_noted_at IS NULL AND w.notified_at <= ?1 AND w.notified_at > ?2 AND u."createdAt" > ?2 AND julianday(u."createdAt") >= julianday('${WELCOME_FROM}') LIMIT 50`
    )
      .bind(ago(SETTLE_MS), ago(WELCOME_WITHIN_MS))
      .all<{ id: string }>();
    for (const { id } of results ?? []) {
      const mine = await env.DB.prepare(`UPDATE waitlist_contact SET signup_noted_at = ? WHERE user_id = ? AND signup_noted_at IS NULL RETURNING user_id`).bind(at, id).first();
      if (!mine) continue;
      if ((await linksOf(env.DB, id)).length) await linksNoted(env.DB, id, at);
      if (await noteAdmins(env, id)) n++;
    }
  } catch (e) {
    console.error("waitlist sign-up notes not sent", String((e as Error)?.message || e).slice(0, 120));
  }
  return n;
}

type Due = { id: string; email: string; name: string | null; brand: string | null; phone: string | null; claimed: string | null; tries: number; lang: string | null };

/** One try at Jan's welcome: "full" (the day's cap), "sent", or "not". The
 *  row is claimed first (only as it was read, so two at once try once). A
 *  try cut off here stays a claim without welcome_at: due again later. */
async function tryWelcome(env: WaitlistEnv, u: Due, at: string): Promise<"full" | "sent" | "not"> {
  const day = capDay();
  if (!(await reserveDailyLimit(env.DB, WELCOME_CAP, WELCOME_PER_DAY).catch(() => false))) return "full";
  let sent = false;
  try {
    const row = await env.DB.prepare(
      `UPDATE waitlist_contact SET welcome_claim_at = ?2, welcome_tries = welcome_tries + 1, welcome_link = COALESCE(welcome_link, ?3), welcome_lang = COALESCE(welcome_lang, ?5)
        WHERE user_id = ?1 AND welcome_at IS NULL AND welcome_claim_at IS ?4 RETURNING welcome_link AS link, welcome_lang AS lang`
    )
      .bind(u.id, at, (await linksOf(env.DB, u.id))[0] ?? "", u.claimed, isLang(u.lang) ? u.lang : DEFAULT_LANG)
      .first<{ link: string; lang: string | null }>();
    if (!row) return "not";
    const brand = brandOf(u.brand);
    const mail = { to: u.email, ...janWelcome(brand, u.name, row.link || null, isLang(row.lang) ? row.lang : DEFAULT_LANG), brand, from: `jan@${brand.mailDomain}`, fromName: "Jan", replyTo: WELCOME_REPLY_TO, textIsData: true };
    sent = (await platformEmailOutcome(env.RESEND_API_KEY || "", mail, `waitlist-welcome:${u.id}`)) === "sent";
    if (sent) await env.DB.prepare(`UPDATE waitlist_contact SET welcome_at = ? WHERE user_id = ?`).bind(at, u.id).run();
    return sent ? "sent" : "not";
  } finally {
    // Only what went out counts
    if (!sent) await releaseDailyAmount(env.DB, WELCOME_CAP, 1, day);
  }
}

/** A company, a team or an AI of theirs. u: the SQL of the user's id */
const IN_SQL = (u: string) => `(EXISTS (SELECT 1 FROM "company" c WHERE c.user_id = ${u})
              OR EXISTS (SELECT 1 FROM company_member m WHERE m.user_id = ${u})
              OR EXISTS (SELECT 1 FROM mcp_grant g WHERE g.user_id = ${u} AND g.revoked_at IS NULL))`;
/** Open invites to their verified address (a team, or a company to take over) */
const INVITES_SQL = (u: string) => `company_invite i JOIN "user" iu ON iu.id = ${u} AND iu.emailVerified = 1 AND i.email = lower(iu.email)
              WHERE i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ${Date.now()}`;
const WAITING_SQL = (u: string) => `NOT ${IN_SQL(u)} AND NOT EXISTS (SELECT 1 FROM ${INVITES_SQL(u)})`;

/** The 15-minute cron: Jan's welcomes, the admins' notes about new sign-ups,
 *  and the notes about first links that came after those. SETTLE_MS after
 *  the first time there at the soonest, with or without a link; each once.
 *  notes: the admins' notes sent */
export async function waitlistTick(env: WaitlistEnv, now = Date.now()): Promise<{ welcomes: number; notes: number }> {
  const at = new Date(now).toISOString();
  const ago = (ms: number) => new Date(now - ms).toISOString();
  const settled = ago(SETTLE_MS);
  const list = async (where: string, ...args: (string | number)[]) =>
    (await env.DB.prepare(`SELECT u.id, u.email, u.name, u.brand, w.phone, w.welcome_claim_at AS claimed, w.welcome_tries AS tries, COALESCE(pc.lang, sf.lang) AS lang FROM waitlist_contact w JOIN "user" u ON u.id = w.user_id LEFT JOIN plan_mail_code pc ON pc.user_id = u.id LEFT JOIN start_flow sf ON sf.user_id = u.id WHERE ${where} LIMIT 50`).bind(...args).all<Due>()).results ?? [];
  let welcomes = 0;
  if (env.RESEND_API_KEY) {
    const unsent = `w.welcome_at IS NULL AND w.notified_at <= ?1 AND u."createdAt" > ?2 AND julianday(u."createdAt") >= julianday('${WELCOME_FROM}') AND ${WAITING_SQL("u.id")}`;
    const again = WELCOME_AGAIN_MS.map((ms, i) => `(w.welcome_tries = ${i + 1} AND w.welcome_claim_at <= '${ago(ms)}')`).join(" OR ");
    for (const u of await list(`${unsent} AND (w.welcome_tries = 0 OR ${again})`, settled, ago(WELCOME_WITHIN_MS))) {
      const r = await tryWelcome(env, u, at).catch((e) => (console.error("waitlist welcome not sent", String((e as Error)?.message || e).slice(0, 120)), "not" as const));
      if (r === "full") break;
      if (r === "sent") welcomes++;
    }
    // Every try failed: a person looks (said once)
    for (const u of await list(`${unsent} AND w.welcome_tries >= ?3 AND w.welcome_claim_at <= ?4`, settled, ago(WELCOME_WITHIN_MS), WELCOME_TRIES, ago(SETTLE_MS))) {
      await alertOwner(env, `waitlist-welcome:${u.id}`, `Waiting list: Jan's welcome to ${u.email} didn't go out`, `<p>Tried ${WELCOME_TRIES} times, not again. Write to ${escHtml(u.email)} by hand.</p>`, 400 * 86400_000);
    }
  }
  let notes = await signupNotes(env, now);
  for (const u of await list(`w.links_at <= ?1 AND w.links_noted_at IS NULL`, settled)) {
    const links = await linksOf(env.DB, u.id);
    // All removed again: a next first one counts
    if (!links.length) {
      await env.DB.prepare(`UPDATE waitlist_contact SET links_at = NULL WHERE user_id = ?`).bind(u.id).run();
      continue;
    }
    await linksNoted(env.DB, u.id, at);
    if (await noteAdmins(env, u.id, "Added links")) notes++;
  }
  return { welcomes, notes };
}

/** The admins' note about their sign-up is still to come (waitlistTick) */
async function signupNoteDue(db: D1Database, userId: string): Promise<boolean> {
  const r = await db.prepare(`SELECT notified_at, signup_noted_at FROM waitlist_contact WHERE user_id = ?`).bind(userId).first<{ notified_at: string | null; signup_noted_at: string | null }>().catch(() => null);
  return !!r?.notified_at && !r.signup_noted_at;
}

/** The number they left, or null */
async function phoneOf(db: D1Database, userId: string): Promise<string | null> {
  return (await db.prepare(`SELECT phone FROM waitlist_contact WHERE user_id = ?`).bind(userId).first<{ phone: string | null }>().catch(() => null))?.phone ?? null;
}

/** The waiting list for the admins (GET /admin/api/waitlist): people with
 *  a link or a waitlist row (they saw the block), no company and no AI
 *  connected, newest first, each with all their links.
 *  terms_at, terms_version: when they last accepted the terms and which
 *  (terms-versions.ts; null: never), for Jan before a call */
type AdminRow = { email: string; name: string; brand: string | null; created_at: string; entry: string | null; phone: string | null; phone_at: string | null; consented_at: string | null; consent_text: string | null; welcome_at: string | null; terms_at: string | null; terms_version: string | null };
export async function waitlistForAdmin(db: D1Database, limit = 500): Promise<(AdminRow & { links: string[] })[]> {
  // entry: their way in (signup-source.ts; without migration 0199: null)
  const read = (entry: string) =>
    db
        .prepare(
          `SELECT u.email, u.name, u.brand, u."createdAt" AS created_at, ${entry} AS entry, fi.links, w.phone, w.phone_at, w.consented_at, w.consent_text, w.welcome_at,
                  (SELECT t.at FROM user_terms t WHERE t.user_id = u.id AND t.status = 'accepted' ORDER BY t.at DESC, t.version_id DESC LIMIT 1) AS terms_at,
                  (SELECT t.version_id FROM user_terms t WHERE t.user_id = u.id AND t.status = 'accepted' ORDER BY t.at DESC, t.version_id DESC LIMIT 1) AS terms_version
             FROM "user" u LEFT JOIN founder_intro fi ON fi.user_id = u.id LEFT JOIN waitlist_contact w ON w.user_id = u.id
            WHERE (w.user_id IS NOT NULL OR (fi.links IS NOT NULL AND fi.links != '[]'))
              AND ${WAITING_SQL("u.id")}
            ORDER BY u."createdAt" DESC LIMIT ?`
        )
        .bind(Math.max(1, Math.min(limit, 2000)))
        .all<AdminRow & { links: string | null }>();
  const rows = ((await read(`(SELECT s.entry FROM signup_source s WHERE s.user_id = u.id)`).catch(() => read("NULL"))).results ?? []);
  return rows.map((r) => ({ ...r, links: listOf(r.links) }));
}

const tokenKey = async (token: string) => "waitlist:" + (await sha256Hex(token));

/** An emailed sign-in link to the thank-you page was made (sign-in.ts): the
 *  address this browser gave and its first visit go with it, on the server */
export async function rememberForLink(db: D1Database, request: Request, url: URL, token: string, expiresAt: Date, entry?: string): Promise<void> {
  const link = waitlistGiven(request, url);
  if (!link) return;
  const now = new Date().toISOString();
  // (with the way in the sign-in that asked for it set: signup-source.ts entry)
  const t = readFirstTouch(request.headers.get("cookie"));
  const value = JSON.stringify({ u: link, s: t && entry ? { ...t, w: entry } : t });
  await db
    .batch([
      db.prepare(`DELETE FROM "verification" WHERE identifier LIKE 'waitlist:%' AND "expiresAt" < ?`).bind(now),
      db.prepare(`INSERT INTO "verification" (id, identifier, value, "expiresAt", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), await tokenKey(token), value, expiresAt.toISOString(), now, now)
    ])
    .catch((e) => console.error("waitlist link not kept", String((e as Error)?.message || e).slice(0, 120)));
}

/** That link was used and signed in userId: its address saved as the
 *  cookie's would be (checked again; only into an empty list), its first
 *  visit only for an account made within the hour without one; nothing for
 *  someone already in */
export async function keepFromLink(db: D1Database, token: string, userId: string): Promise<void> {
  const row = await db
    .prepare(`DELETE FROM "verification" WHERE identifier = ? AND "expiresAt" > ? RETURNING value`)
    .bind(await tokenKey(token), new Date().toISOString())
    .first<{ value: string }>()
    .catch(() => null);
  if (!row) return;
  let o: { u?: unknown; s?: FirstTouch | null } = {};
  try {
    o = JSON.parse(row.value);
  } catch {
    return;
  }
  // Someone already in: nothing from a link, not even where they came from
  if (await elsewhere(db, userId)) return;
  // Where they came from: only for an account made just now (start-flow.ts)
  if (o.s) await sourceOfNewAccount(db, userId, o.s);
  const link = waitlistUrl(o.u);
  // (asked for by whoever knew the address: only as the first one)
  if (link) await addLinks(db, userId, [link], true);
}

/** Where someone signed in stands: with a company, a team or an AI ("in"),
 *  invited, or on the waiting list; null: it can't be read now */
type Standing = "in" | "invited" | "waiting";
/** in, invited or waiting, whatever the waiting list's switch; null when the read failed */
export async function readStanding(db: D1Database, userId: string): Promise<Standing | null> {
  return db
    .prepare(`SELECT ${IN_SQL("?1")} AS here, EXISTS (SELECT 1 FROM ${INVITES_SQL("?1")}) AS invited`)
    .bind(userId)
    .first<{ here: number; invited: number }>()
    .then((r): Standing => (r?.here ? "in" : r?.invited ? "invited" : "waiting"))
    .catch((e) => (console.error("waitlist: account not read", String((e as Error)?.message || e).slice(0, 120)), null));
}
/** Not for the waiting list's own pages: in, or invited. A failed read: no */
const elsewhere = async (db: D1Database, userId: string): Promise<boolean> => {
  const s = await readStanding(db, userId);
  return s === "in" || s === "invited";
};
/** For /dashboard and /start. No waiting list, or a failed read: "in" (as they were) */
export const standing = async (env: Pick<Env, "DB" | "WAITLIST">, userId: string): Promise<Standing> => (waitlistOn(env) && (await readStanding(env.DB, userId))) || "in";

/** An open invite, as the dashboard shows it. A member's opens there, at
 *  /invite/<id>; an admin's or the owner's only by the link in the mailbox,
 *  which can be sent there again (mcp-members.ts ownInvite) */
export type DashboardInvite = { id: string; company: string; role: "member" | "admin" | "owner"; by: string | null };
export async function invitesOf(db: D1Database, userId: string): Promise<DashboardInvite[]> {
  const { results } = await db
    .prepare(`SELECT i.id, (SELECT name FROM "company" WHERE id = i.company_id) AS company, (SELECT email FROM "user" WHERE id = i.invited_by) AS inviter, i.role FROM ${INVITES_SQL("?1")} ORDER BY i.expires_at DESC LIMIT 10`)
    .bind(userId)
    .all<{ id: string; company: string | null; inviter: string | null; role: string }>();
  return (results ?? []).map((r) => ({ id: r.id, company: r.company || "a company", role: r.role === "member" || r.role === "admin" ? r.role : "owner", by: r.inviter }));
}

/** What the block shows them */
export const waitingView = async (db: D1Database, userId: string): Promise<WaitlistView> => {
  const [phone, links] = await Promise.all([phoneOf(db, userId), linksOf(db, userId)]);
  return { phone, links };
};

const see = (to: string, cookies: string[] = []) => {
  const headers = new Headers({ Location: to, "Cache-Control": "no-store" });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 303, headers });
};
const toSignIn = (url: URL, cookies: string[] = [], next = WAITLIST_THANKS_PATH) => see(`${SIGN_IN_PATH}?next=${encodeURIComponent(next)}`, cookies);

/** Where the block was: back there after its forms (a name, never an address) */
const cameFrom = (form: URLSearchParams): { home: string; from?: "dashboard" } => (form.get("from") === "dashboard" ? { home: "/dashboard", from: "dashboard" } : { home: WAITLIST_THANKS_PATH });

type LandingPage = (request: Request, url: URL, lang: Lang, form?: LandingForm) => Response;

const thanksPage = (url: URL, lang: Lang, call: WaitlistView, cookies: string[] = [], status = 200) => {
  const headers = new Headers({ "Content-Type": "text/html;charset=utf-8", "Content-Language": langTag(lang), "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(waitlistThanksHTML(lang, call, brandOfHost(url.hostname)), { status, headers });
};

/** /waitlist (POST), /waitlist/thanks and /waitlist/call (GET),
 *  /waitlist/phone and /waitlist/links (POST), or null for any other path. ctx: the emails go after the page. */
export async function handleWaitlist(request: Request, env: Env, url: URL, auth: Auth, landingPage: LandingPage, ctx?: Pick<ExecutionContext, "waitUntil">): Promise<Response | null> {
  const p = url.pathname;
  const later = async (work: Promise<void>) => (ctx ? ctx.waitUntil(work.catch(() => {})) : await work.catch(() => {}));
  if (p === WAITLIST_PHONE_PATH) {
    if (request.method !== "POST") return see(WAITLIST_THANKS_PATH);
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
    if (!session) return see("/");
    if (await elsewhere(env.DB, session.user.id)) return see("/dashboard");
    const body = await request.text().catch(() => "");
    const form = new URLSearchParams(body.length <= 2000 ? body : "");
    const asked = form.get("lang");
    const lang: Lang = isLang(asked) ? asked : langOf(request);
    const raw = String(form.get("phone") || "");
    const value = raw.trim().slice(0, 30);
    const phone = waitlistPhone(raw);
    const { home, from } = cameFrom(form);
    const again = async (error: WaitlistView["error"], status: number) => thanksPage(url, lang, { links: await linksOf(env.DB, session.user.id), from, error, value }, [], status);
    if (!phone) return again("phone", 400);
    // No number without the OK that the call may be recorded
    if (form.get("record") !== "1") return again("consent", 400);
    // Kept with the OK (when, and the box as they saw it), a few times a day
    // at most (past that, the page shows the number kept); the admins hear
    // of the first number only
    const before = await phoneOf(env.DB, session.user.id);
    if (before !== phone && !(await reserveDailyLimit(env.DB, `waitlist_phone:${session.user.id}`, PHONE_CHANGES_PER_DAY).catch(() => false))) return see(home);
    const at = new Date().toISOString();
    const stored = await env.DB.prepare(
      `INSERT INTO waitlist_contact (user_id, phone, phone_at, consented_at, consent_text) VALUES (?1, ?2, ?3, ?3, ?4)
       ON CONFLICT(user_id) DO UPDATE SET phone = excluded.phone, phone_at = excluded.phone_at, consented_at = excluded.consented_at, consent_text = excluded.consent_text`
    )
      .bind(session.user.id, phone, at, stringsOf(lang).landing.callRecord)
      .run()
      .then(() => true)
      .catch((e) => (console.error("waitlist phone not stored", String((e as Error)?.message || e).slice(0, 120)), false));
    // Not kept (no table yet, the database down): said, never dropped quietly
    if (!stored) return again("failed", 503);
    // (the admins' note about a new sign-up still to come has the number)
    if (before === null && !(await signupNoteDue(env.DB, session.user.id))) {
      await later(
        linksOf(env.DB, session.user.id).then(async (links) => {
          if (links.length) await linksNoted(env.DB, session.user.id, at);
          await noteAdmins(env, session.user.id, "Left a phone number");
        })
      );
    }
    return see(home);
  }
  // Their links: add (one or more), or remove one
  if (p === WAITLIST_LINKS_PATH) {
    if (request.method !== "POST") return see(WAITLIST_THANKS_PATH);
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
    if (!session) return toSignIn(url, [], WAITLIST_CALL_PATH);
    const userId = session.user.id;
    if (await elsewhere(env.DB, userId)) return see("/dashboard");
    const body = await request.text().catch(() => "");
    const form = new URLSearchParams(body.length <= 4 * LINKS_MAX * LINK_MAX ? body : "");
    const asked = form.get("lang");
    const lang: Lang = isLang(asked) ? asked : langOf(request);
    const { home, from } = cameFrom(form);
    const again = async (error: WaitlistView["error"], value: string, status: number) => thanksPage(url, lang, { ...(await waitingView(env.DB, userId)), from, error, value }, [], status);
    const gone = form.get("remove");
    if (gone !== null) {
      const ok = await changeLinks(env.DB, userId, (was) => (was.includes(gone) ? was.filter((l) => l !== gone) : null));
      return ok ? see(home) : again("linkFailed", "", 503);
    }
    const raw = String(form.get("links") || "");
    const { links, bad } = parseLinks(raw);
    const r = links.length ? await addLinks(env.DB, userId, links) : { ok: true, full: [] };
    if (!r.ok) return again("linkFailed", raw.trim(), 503);
    if (r.full.length) return again("linkMany", "", 400);
    // What isn't an address stays in the field; the rest is added
    return bad.length || !links.length ? again("link", bad.join(" ").slice(0, LINK_MAX), 400) : see(home);
  }
  // The call block on its own (from Jan's welcome): signed in first
  if (p === WAITLIST_CALL_PATH) {
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
    if (!session) return toSignIn(url, [], WAITLIST_CALL_PATH);
    if (await elsewhere(env.DB, session.user.id)) return see("/dashboard");
    await later(seenWaiting(env, session.user, brandOfHost(url.hostname), Date.now(), langOf(request)));
    return thanksPage(url, langOf(request), await waitingView(env.DB, session.user.id));
  }
  if (p === WAITLIST_THANKS_PATH) {
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
    const link = given(request, url);
    // Signed out: to the sign-in page with what they gave, else home
    if (!session) return link ? toSignIn(url) : see("/");
    // Someone already in (a company, or an AI connected): not a waiting
    // list's; the dashboard, nothing written
    if (await elsewhere(env.DB, session.user.id)) return see("/dashboard", link ? [cookie(url, "", 0)] : []);
    if (link) await addLinks(env.DB, session.user.id, [link.link], link.carried);
    await later(seenWaiting(env, session.user, brandOfHost(url.hostname), Date.now(), langOf(request)));
    return thanksPage(url, langOf(request), await waitingView(env.DB, session.user.id), link ? [cookie(url, "", 0)] : []);
  }
  if (p !== WAITLIST_PATH) return null;
  if (request.method !== "POST") return see("/");
  const body = await request.text().catch(() => "");
  const form = new URLSearchParams(body.length <= 4000 ? body : "");
  // The hidden field: a bot. Home, nothing kept
  if (form.get(WAITLIST_HONEYPOT)) return see("/");
  const asked = form.get("lang");
  const lang: Lang = isLang(asked) ? asked : langOf(request);
  // The home page's form: on to the interview; a door page's: the waiting list
  const home = form.get("to") === "interview";
  const next = home ? INTERVIEW_PATH : WAITLIST_THANKS_PATH;
  const json = (request.headers.get("accept") || "").startsWith("application/json");
  const answer = (v: Record<string, unknown>, status = 200, set?: string) => Response.json(v, { status, headers: { "Cache-Control": "no-store", ...(set ? { "Set-Cookie": set } : {}) } });
  const count = (...details: string[]) => later(countField(env.DB, request, brandOfHost(url.hostname), lang, details));
  // The page saw an email address there when they pressed GO (it isn't sent)
  if (form.get("seen") === "email") return await count("email"), new Response(null, { status: 204 });
  // Checked as sent; only the copy shown back is cut
  const raw = String(form.get("url") || "");
  const typed = typedLink(raw);
  if (EMAIL_TYPED.test(typed) && typed.length <= 254) {
    await count("email");
    const error = stringsOf(lang).landing.isEmail;
    return json ? answer({ email: true, error }, 400) : landingPage(request, url, lang, { error, url: typed, door: !home });
  }
  const link = waitlistUrl(raw);
  const error = stringsOf(lang).landing.badUrl;
  if (!link) return json ? answer({ error }, 400) : landingPage(request, url, lang, { error, url: typed.slice(0, LINK_MAX), door: !home });
  // was: an email address was in it before ("counted": that one is counted)
  const was = form.get("was");
  await count("go", ...(was === "email" ? ["email"] : []), ...(was === "email" || was === "counted" ? ["email-link"] : []), ...(typed.startsWith("@") ? ["handle"] : []));
  const keep = waitlistCookie(url, link);
  // Signed in already: kept now, on to the page it was for
  const session = request.headers.has("cookie") ? await auth.api.getSession({ headers: request.headers }).catch(() => null) : null;
  // Signed out, from the home page: the funnel's Start, no one named
  if (home && !session && fromOurPage(request)) await later(countPressed(env.DB, request, brandOfHost(url.hostname)));
  if (json) return answer(session ? { go: next } : home ? { ok: true, next } : { ok: true }, 200, keep);
  return session ? see(next, [keep]) : toSignIn(url, [keep], next);
}
