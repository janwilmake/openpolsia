// Terms versions (research/notice-mailer.md): which text of /terms and
// /privacy a user agreed to, and which one they were told about.
//
// The rule (Jan, 9 Dec 2026):
// - Small edits (clarifications, a new sign-in option, anything not worse
//   for users) go straight onto the live pages (and a scheduled version's
//   pages) with a new "Last updated". No version, no publish: git history
//   is the archive, and the live pages aren't hash-checked.
// - A version with a notice only for a change worse for users (fees, fewer
//   rights, new data use), like 2027-02-01.
// - A version can be published again in place (new hash) while nothing
//   was sent: no user notified or accepted, no notice email claimed for
//   it. After that it is locked: a change is a new id.
//
// - terms_version: each published version, its id (a date like
//   2027-02-01), when it takes effect, and a SHA-256 of each page as
//   rendered for OpenPolsia when it was published (the live pages, or a
//   text given for a version that isn't live yet). The admin publishes one
//   (POST /admin/api/terms); nothing publishes by itself.
// - user_terms, per user and version:
//   - accepted, how "consent": Allow on the MCP consent page, under "By
//     allowing, you accept our Terms" (mcp-oauth.ts):
//     the version in force at that moment.
//   - accepted, how "sign-in": a sign-in that completed from a page of ours
//     with the line "By signing in you accept ..." (sign-in.ts): Google
//     and Microsoft from /sign-in's buttons (the sign-in's own state says so,
//     auth.ts signInPageAuth), an emailed link by its own page's button.
//     New and existing accounts. A sign-in from anywhere else (an invite's
//     page, the admin's) records nothing: no line there; nor does an app's
//     visitor (app-auth.ts: they have no account here).
//   - accepted, how "takeover": Take over on a handover's page, under the
//     same line (mcp-members.ts handoverPage).
//   - accepted, how "start": the button of the start flow ("Jan builds it
//     for me"), when a company was made there; none since 24 Dec 2026.
//   - accepted, how "confirm": "Confirm in the chat" turned on, on the
//     Account page, under "Turning it on accepts our Terms"
//     (account-routes.ts).
//   - accepted, how "phone-ai": AI on the phone turned on, on its page, under
//     "Turning it on accepts the above and our terms" (phone-ai-page.ts).
//   - accepted, how "accept": OK on the dashboard's one line (POST
//     /api/terms/accept): about new terms, shown after a notice until the
//     version takes effect; or about the terms in force, for an account
//     that never accepted any (unacceptedTerms).
//   - notified, how "notice": the notice email about that version was
//     sent to them (notices.ts). Existing users never accepted a recorded
//     version: the notice is what the record holds for them, and terms §16
//     ("If you keep using the service after that, you accept the new
//     terms") makes continued use after effective_at their acceptance.
//     The report counts those (a connected agent used after the date);
//     nothing is written for it.
//   An accepted row is never turned back into notified.
import termsPageHTML from "../../public/terms.html";
import privacyPageHTML from "../../public/privacy.html";
import terms20270201HTML from "../../public/terms-2027-02-01.html";
import privacy20270201HTML from "../../public/privacy-2027-02-01.html";
import terms20270201bHTML from "../../public/terms-2027-02-01-b.html";
import privacy20270201bHTML from "../../public/privacy-2027-02-01-b.html";
import terms20270201cHTML from "../../public/terms-2027-02-01-c.html";
import privacy20270201cHTML from "../../public/privacy-2027-02-01-c.html";
import terms20270201dHTML from "../../public/terms-2027-02-01-d.html";
import privacy20270201dHTML from "../../public/privacy-2027-02-01-d.html";
import terms20270201eHTML from "../../public/terms-2027-02-01-e.html";
import privacy20270201eHTML from "../../public/privacy-2027-02-01-e.html";
import terms20270201fHTML from "../../public/terms-2027-02-01-f.html";
import privacy20270201fHTML from "../../public/privacy-2027-02-01-f.html";
import terms20270201hHTML from "../../public/terms-2027-02-01-h.html";
import privacy20270201hHTML from "../../public/privacy-2027-02-01-h.html";
import terms20270201iHTML from "../../public/terms-2027-02-01-i.html";
import privacy20270201iHTML from "../../public/privacy-2027-02-01-i.html";
import terms20270201jHTML from "../../public/terms-2027-02-01-j.html";
import privacy20270201jHTML from "../../public/privacy-2027-02-01-j.html";
import terms20270201kHTML from "../../public/terms-2027-02-01-k.html";
import privacy20270201kHTML from "../../public/privacy-2027-02-01-k.html";
import terms20270201lHTML from "../../public/terms-2027-02-01-l.html";
import privacy20270201lHTML from "../../public/privacy-2027-02-01-l.html";
import terms20270201mHTML from "../../public/terms-2027-02-01-m.html";
import privacy20270201mHTML from "../../public/privacy-2027-02-01-m.html";
import { AUTO_CONNECT_TERMS } from "./auto-connect-terms";
import { ORDER_TERMS } from "./order-terms";
import { PHONE_AI_TERMS } from "./phone-ai-terms";
import { SETUP_MEASURE_TERMS } from "./measure-terms";
import { X_CHARGED } from "../capabilities/social/x-price";
import { renderPricePage } from "./pages/price-pages";
import { sha256Hex } from "./encode";
import { BV, partyOf } from "./entity";
import type { Env } from "./types";

export type LegalPage = "terms" | "privacy";

/** The version for the texting form that opens filled in (PR 1044). Its date is
 *  a placeholder until the release of #1044, which has to go in the same one:
 *  notices-test fails until the date is set and #1044's code is here. Set it to
 *  the start of that release, also in the two files' "in force from" line
 *  (research/notice-mailer.md has the steps). */
export const PREFILL_PLACEHOLDER = "2027-01-31T00:00:00Z";
export const PREFILL_TERMS = { id: "2027-02-01-h", effectiveAt: "2026-12-28T10:51:00Z" };

/** The version with "Open call" on the privacy page (RSVPs for Jan's weekly
 *  open call, the Firmkit company's app "opencall"). Its date is right for a
 *  release on 31 Dec 2026 (UTC); later: that day, also in the two files' "in
 *  force from" line. Before anyone gets the page's link (research/notice-mailer.md). */
export const OPEN_CALL_TERMS = { id: "2027-02-01-k", effectiveAt: "2026-12-31T12:00:00Z" };

/** The version whose privacy page names ScrapeCreators, which we use to read
 *  founders' public business pages on Instagram and Facebook. Its date is
 *  the release day, in UTC: released later, set it again, also in the two files' "in force
 *  from" line (research/notice-mailer.md). */
export const SOCIAL_LOOKUP_TERMS = { id: "2027-02-01-l", effectiveAt: "2027-01-01T16:00:00Z" };

/** The version whose privacy page says who reads the messages of a person's
 *  own social account in a company's inbox (social/inbox-share.ts; Jan, 2 Jan
 *  2027). In force before PERSONAL_INBOX_COMPANIES opens it. Its date is the
 *  release day, in UTC, also in the two files' "in force from" line. */
export const SHARED_INBOX_TERMS = { id: "2027-02-01-m", effectiveAt: "2027-01-02T12:00:00Z" };

/** Versions written before they take effect (research/notice-mailer.md):
 *  readable at /terms/<id> and /privacy/<id> from now on, and served as
 *  /terms and /privacy themselves from effectiveAt. Their pages are the
 *  final text (no markers or blocks: nothing from env or the date), so they
 *  render the same before and after it. Publish one with its texts as /terms/<id>
 *  and /privacy/<id> render them for OpenPolsia (POST /admin/api/terms). */
export const SCHEDULED_VERSIONS: readonly { id: string; effectiveAt: string; terms: string; privacy: string }[] = [
  // In force earlier than its id says (planned for 1 February 2027; Jan, 18 Dec 2026).
  // Pricing v3's billing part, the flat fee, ads, Wilmake B.V. instead of W (the notice terms-2027-02)
  { id: "2027-02-01", effectiveAt: "2026-12-21T00:00:00Z", terms: terms20270201HTML, privacy: privacy20270201HTML },
  // 2027-02-01 (locked: in force and accepted) and Open Access: the card
  // copy and receipt email of agents' top-ups, what pay-per-call apps keep,
  // the key cookie. No notice: it describes an opt-in feature, /billing
  // asks before anything is charged (Jan's rule, 21 Dec 2026). Set to just
  // after the ship; published then (research/notice-mailer.md).
  { id: "2027-02-01-b", effectiveAt: "2026-12-22T12:00:00Z", terms: terms20270201bHTML, privacy: privacy20270201bHTML },
  // 2027-02-01-b (locked from its date) and Verified revenue: what "Show
  // revenue publicly" keeps and publishes (privacy only; the terms differ in
  // their line under the title and their privacy link). No notice: opt-in,
  // the owner agrees to the text first. effectiveAt is a placeholder: set to
  // just after #870 ships, then published (research/notice-mailer.md).
  { id: "2027-02-01-c", effectiveAt: "2026-12-23T12:00:00Z", terms: terms20270201cHTML, privacy: privacy20270201cHTML },
  // 2027-02-01-c (locked from its date) and orders in other companies' apps:
  // what is charged and sent after a yes in the chat, what happens when it
  // isn't placed, what is kept. No notice: opt-in, and it takes the new line
  // at the switch (account-pages.ts CONFIRM_RISK). Its date: order-terms.ts;
  // nothing can be ordered before it is in force and published.
  { ...ORDER_TERMS, terms: terms20270201dHTML, privacy: privacy20270201dHTML },
  // 2027-02-01-d (locked from its date) and measuring the setup plan: for
  // each item when it was planned (its place, who chose it), done or dropped,
  // and two 14-day totals of the company's visitors, form submissions and
  // payments around it (how many, and the amounts per currency), kept until
  // the company is deleted (privacy only; the terms differ in their line
  // under the title and their privacy link). No notice (Jan's yes, 27 Dec
  // 2026): totals made from data we keep already, for the purpose the page
  // names already (improving the product), seen only as totals across
  // companies; nothing about a visitor or customer. Its date: measure-terms.ts,
  // where measuring starts too; publish it before then. Also the texts we send
  // people who booked a call with us and ticked the box ("Texts from us", in
  // both pages): added in place on 27 Dec 2026, before it was in force or
  // accepted. No notice: opt-in. And registering to text US numbers (privacy
  // section 2, the same day): what its page asks, sends to Twilio, keeps and
  // forgets (texting.ts), there before it opens. No notice: opt-in.
  // And the Cookies section, the same day: every cookie our code sets, by name
  // (op_connect before it is set; op_start is gone). No notice: it says what
  // is there already. notices-test fails when code sets one it doesn't name.
  // And "Calls with us", the same day: our own number records calls since then
  // (the Firmkit company's app "line"). No notice: callers hear it first. It
  // also says what an AI on that number does, before we use one there (our own
  // calls only; other companies' need the sub-processor notice first).
  { ...SETUP_MEASURE_TERMS, terms: terms20270201fHTML, privacy: privacy20270201fHTML },
  // 2027-02-01-f (locked: in force and accepted) and the texting form that
  // opens filled in (PR 1044; privacy only): what the saved company details
  // hold more, their use across an owner's companies, how long they stay, and
  // the AI's draft the team can read. Only together with #1044 (PREFILL_TERMS).
  // No notice to all users (Jan, 28 Dec 2026): founders add the details or agree
  // to saving them, and nothing goes to Twilio before their yes. Companies that
  // began registering under -f are mailed first (research/notice-mailer.md).
  { ...PREFILL_TERMS, terms: terms20270201hHTML, privacy: privacy20270201hHTML },
  // 2027-02-01-h (locked: in force and accepted) and AI on companies' phones,
  // turned on per company by its owner: the terms' section 7 (what the founder
  // answers for), the privacy page's phone, OpenAI and retention lines, and
  // how long OpenAI keeps what it gets, said as OpenAI says it. No notice:
  // opt-in, off for everyone, and the owner agrees to the text first
  // (phone-ai-page.ts). -g was this with a notice (PR 1031), never published.
  // Its date: phone-ai-terms.ts; nobody can turn it on before it is in force
  // and published (research/notice-mailer.md).
  { ...PHONE_AI_TERMS, terms: terms20270201iHTML, privacy: privacy20270201iHTML },
  // 2027-02-01-i (locked: in force and accepted) and joining a company through
  // its Claude organisation (auto-connect; live before this text): the terms'
  // section 3, and what is received and kept on the privacy page, also of who
  // left a team. Its date: auto-connect-terms.ts, the day of /dpa and
  // /security too. An email or not: Jan decides (research/notice-mailer.md).
  { ...AUTO_CONNECT_TERMS, terms: terms20270201jHTML, privacy: privacy20270201jHTML },
  // 2027-02-01-j (published 30 Dec 2026) and what we keep of who RSVPs for
  // Jan's open call (privacy section 2 only; the terms differ in their line
  // under the title and their privacy link). No notice: only who fills in that
  // form.
  { ...OPEN_CALL_TERMS, terms: terms20270201kHTML, privacy: privacy20270201kHTML },
  // 2027-02-01-k (locked: in force) and who reads founders' public business
  // pages on Instagram and Facebook for us: ScrapeCreators (privacy sections 2
  // and 5), and in the terms, "Who pays": who takes over a company needs no
  // card to accept. No notice (Jan, 1 Jan 2027): the page said already that we
  // look at public business profiles. Only once the data agreement with
  // ScrapeCreators is signed by both (research/notice-mailer.md).
  { ...SOCIAL_LOOKUP_TERMS, terms: terms20270201lHTML, privacy: privacy20270201lHTML },
  // 2027-02-01-l and the messages of a person's own X, Bluesky or Mastodon
  // account in the inbox of the companies they share it with: who reads them,
  // when it is on, and when they go (privacy only). No notice: the person
  // decides per company, and it is closed until this is in force.
  { ...SHARED_INBOX_TERMS, terms: terms20270201mHTML, privacy: privacy20270201mHTML },
  // 2027-02-01-m and the use of X: paid from the wallet, was free. Worse for
  // users, so by our rule a notice at least 30 days before; Jan decided on 28
  // Dec 2026 to let it start without an email, because only his own X accounts
  // are connected. Another user connects X before then: look again
  // (research/notice-mailer.md). It starts when the charging does, x-price.ts
  // X_CHARGED.from.
  { id: "2027-02-01-e", effectiveAt: X_CHARGED.from, terms: terms20270201eHTML, privacy: privacy20270201eHTML }
];

/** The page /terms or /privacy serves at `now`: the newest scheduled
 *  version that took effect, else public/<page>.html. */
export function legalPageAt(page: LegalPage, now = Date.now()): string {
  const v = SCHEDULED_VERSIONS.filter((x) => Date.parse(x.effectiveAt) <= now).sort((a, b) => Date.parse(b.effectiveAt) - Date.parse(a.effectiveAt))[0];
  return v ? v[page] : page === "terms" ? termsPageHTML : privacyPageHTML;
}

/** /terms/<id> or /privacy/<id>: a scheduled version's page, or null. */
export function versionPage(path: string): { page: LegalPage; html: string } | null {
  const m = path.match(/^\/(terms|privacy)\/(\d{4}-\d{2}-\d{2}(?:-[a-z0-9]{1,20})?)$/);
  const v = m ? SCHEDULED_VERSIONS.find((x) => x.id === m[2]) : undefined;
  return m && v ? { page: m[1] as LegalPage, html: v[m[1] as LegalPage] } : null;
}

/** A legal page with its markers filled (price-pages.ts), in OpenPolsia's text. */
export const renderLegalPage = (page: LegalPage, html: string, env: Env, now = Date.now()): Promise<string> => renderPricePage(`/${page}`, html, env, now);

export interface TermsVersion {
  id: string;
  effective_at: string;
  terms_hash: string;
  privacy_hash: string;
  note: string | null;
  url: string | null;
  published_at: string;
  published_by: string | null;
}

/** A version id: a date, optionally with a suffix (2027-02-01, 2027-02-01-b). */
export const VERSION_ID = /^\d{4}-\d{2}-\d{2}(?:-[a-z0-9]{1,20})?$/;

/** The SHA-256 of the live /terms and /privacy as OpenPolsia renders them
 *  now (price-pages.ts fills the plan's price and the fee's blocks; a
 *  scheduled version from its date). */
export async function liveTermsHashes(env: Env, now = Date.now()): Promise<{ terms: string; privacy: string }> {
  const [terms, privacy] = await Promise.all([renderLegalPage("terms", legalPageAt("terms", now), env, now), renderLegalPage("privacy", legalPageAt("privacy", now), env, now)]);
  return { terms: await sha256Hex(terms), privacy: await sha256Hex(privacy) };
}

export async function listVersions(db: D1Database): Promise<TermsVersion[]> {
  return ((await db.prepare(`SELECT * FROM terms_version ORDER BY effective_at DESC, id DESC`).all<TermsVersion>()).results ?? []) as TermsVersion[];
}

export async function getVersion(db: D1Database, id: string): Promise<TermsVersion | null> {
  return (await db.prepare(`SELECT * FROM terms_version WHERE id = ?`).bind(id).first<TermsVersion>()) ?? null;
}

/** The version in force at `now`: the newest that took effect. */
export async function versionInForce(db: D1Database, now = Date.now()): Promise<TermsVersion | null> {
  return (
    (await db
      .prepare(`SELECT * FROM terms_version WHERE effective_at <= ? ORDER BY effective_at DESC, id DESC LIMIT 1`)
      .bind(new Date(now).toISOString())
      .first<TermsVersion>()) ?? null
  );
}

/** Publish a version, or publish it again in place while it isn't locked
 *  (lockedSql). effectiveAt: an ISO time. texts: the version's own terms
 *  and privacy text when it isn't live yet; else the live pages are
 *  hashed. url: where its text can be read (a path on the site such as
 *  /terms, or an https link). */
export async function publishVersion(
  env: Env,
  v: { id?: unknown; effectiveAt?: unknown; note?: unknown; url?: unknown; texts?: unknown },
  by: string,
  now = Date.now()
): Promise<{ version: TermsVersion } | { error: string; status: number }> {
  const id = typeof v.id === "string" ? v.id.trim() : "";
  if (!VERSION_ID.test(id)) return { error: "id: a date like 2027-02-01 (optionally -suffix)", status: 400 };
  const eff = typeof v.effectiveAt === "string" ? Date.parse(v.effectiveAt) : NaN;
  if (!Number.isFinite(eff)) return { error: "effectiveAt: an ISO time, e.g. 2027-02-01T00:00:00Z", status: 400 };
  const note = typeof v.note === "string" ? v.note.trim().slice(0, 500) : null;
  const url = typeof v.url === "string" && v.url.trim() ? v.url.trim() : null;
  if (url && !(/^\/(?!\/)[A-Za-z0-9/_.#-]{0,200}$/.test(url) || /^https:\/\/[^\s"'<>]{1,300}$/.test(url))) return { error: "url: a path on the site (/terms) or an https link", status: 400 };
  let hashes: { terms: string; privacy: string };
  if (v.texts !== undefined) {
    const t = v.texts as { terms?: unknown; privacy?: unknown } | null;
    if (!t || typeof t.terms !== "string" || typeof t.privacy !== "string" || !t.terms.trim() || !t.privacy.trim()) return { error: "texts: {terms, privacy}, both the full text", status: 400 };
    hashes = { terms: await sha256Hex(t.terms), privacy: await sha256Hex(t.privacy) };
  } else {
    // Published ahead of its date: the pages as they read from then on
    hashes = await liveTermsHashes(env, Math.max(now, eff));
  }
  const row = await env.DB.prepare(
    `INSERT INTO terms_version (id, effective_at, terms_hash, privacy_hash, note, url, published_at, published_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET effective_at = excluded.effective_at, terms_hash = excluded.terms_hash, privacy_hash = excluded.privacy_hash,
       note = excluded.note, url = excluded.url, published_at = excluded.published_at, published_by = excluded.published_by
     WHERE NOT ${lockedSql("excluded.id")} RETURNING *`
  )
    .bind(id, new Date(eff).toISOString(), hashes.terms, hashes.privacy, note, url, new Date(now).toISOString(), by)
    .first<TermsVersion>();
  if (!row) return { error: `Version ${id} is locked: a notice about it went out or someone accepted it (publish a new id)`, status: 409 };
  return { version: row };
}

/** A version is locked once a user was notified of it or accepted it, or a
 *  notice email about it was claimed (it may have gone out). A skipped
 *  row (a suppressed address) sent nothing. */
const lockedSql = (idExpr: string) =>
  `(EXISTS (SELECT 1 FROM user_terms WHERE version_id = ${idExpr})
    OR EXISTS (SELECT 1 FROM notice_send s JOIN notice n ON n.id = s.notice_id WHERE n.terms_version = ${idExpr} AND s.status <> 'skipped'))`;

/** Accepted: the version in force (consent, sign-in, takeover, start, confirm) or a given published version
 *  (the dashboard's OK). A notified row becomes accepted; an accepted one
 *  stays as it was. Returns the version id, or null when there is none. */
export async function recordAccepted(db: D1Database, userId: string, how: "consent" | "accept" | "start" | "sign-in" | "takeover" | "confirm" | "phone-ai", versionId?: string, now = Date.now()): Promise<string | null> {
  let v: Pick<TermsVersion, "id" | "effective_at"> | null = versionId ? await getVersion(db, versionId) : await versionInForce(db, now);
  // The switch, while /terms serves the version with orders and nobody
  // published it yet: that is what they saw and accepted
  const from = Date.parse(ORDER_TERMS.effectiveAt);
  if (how === "confirm" && !versionId && now >= from && !(v && Date.parse(v.effective_at) >= from)) v = { id: ORDER_TERMS.id, effective_at: ORDER_TERMS.effectiveAt };
  if (!v || !userId) return null;
  await db
    .prepare(
      `INSERT INTO user_terms (user_id, version_id, status, how, notice_id, at) VALUES (?, ?, 'accepted', ?, NULL, ?)
       ON CONFLICT(user_id, version_id) DO UPDATE SET status = 'accepted', how = excluded.how, at = excluded.at WHERE user_terms.status <> 'accepted'`
    )
    .bind(userId, v.id, how, new Date(now).toISOString())
    .run();
  return v.id;
}

/** Notified: the notice about this version went out to them. Never
 *  overwrites a row (an accepted one stays accepted). */
export async function recordNotified(db: D1Database, userId: string, versionId: string, noticeId: string, now = Date.now()): Promise<void> {
  await db
    .prepare(`INSERT INTO user_terms (user_id, version_id, status, how, notice_id, at) VALUES (?, ?, 'notified', 'notice', ?, ?) ON CONFLICT(user_id, version_id) DO NOTHING`)
    .bind(userId, versionId, noticeId, new Date(now).toISOString())
    .run();
}

/** For the dashboard: the newest version this user was notified of and
 *  hasn't accepted, while it hasn't taken effect yet (after that, using the
 *  service is the acceptance). */
export async function pendingTerms(db: D1Database, userId: string, now = Date.now()): Promise<{ id: string; effectiveAt: string; url: string | null } | null> {
  const row = await db
    .prepare(
      `SELECT v.id, v.effective_at, v.url FROM user_terms t JOIN terms_version v ON v.id = t.version_id
        WHERE t.user_id = ? AND t.status = 'notified' AND v.effective_at > ? ORDER BY v.effective_at DESC LIMIT 1`
    )
    .bind(userId, new Date(now).toISOString())
    .first<{ id: string; effective_at: string; url: string | null }>()
    .catch(() => null);
  return row ? { id: row.id, effectiveAt: row.effective_at, url: row.url } : null;
}

/** The version in force, for an account that never accepted one that took
 *  effect (being notified isn't accepting); else null. A failed read: null. */
export async function unacceptedTerms(db: D1Database, userId: string, now = Date.now()): Promise<string | null> {
  const at = new Date(now).toISOString();
  const row = await db
    .prepare(
      `SELECT id FROM terms_version WHERE effective_at <= ?2
          AND NOT EXISTS (SELECT 1 FROM user_terms t JOIN terms_version v ON v.id = t.version_id WHERE t.user_id = ?1 AND t.status = 'accepted' AND v.effective_at <= ?2)
        ORDER BY effective_at DESC, id DESC LIMIT 1`
    )
    .bind(userId, at)
    .first<{ id: string }>()
    .catch(() => null);
  return row?.id ?? null;
}

/** POST /api/terms/accept {version}: the signed-in user's OK (worker.ts
 *  checks the session and that the request is same-origin). Only a
 *  version they were notified of, or the one in force (unacceptedTerms). */
export async function acceptTerms(db: D1Database, userId: string, body: unknown, now = Date.now()): Promise<{ ok: true; version: string } | { error: string; status: number }> {
  const version = body && typeof body === "object" && typeof (body as any).version === "string" ? String((body as any).version) : "";
  if (!VERSION_ID.test(version)) return { error: "version", status: 400 };
  const mine = await db.prepare(`SELECT status FROM user_terms WHERE user_id = ? AND version_id = ?`).bind(userId, version).first<{ status: string }>();
  if (!mine && (await unacceptedTerms(db, userId, now)) !== version) return { error: "Not a version you were asked about", status: 404 };
  await recordAccepted(db, userId, "accept", version, now);
  return { ok: true, version };
}

/** GET /admin/api/terms: the versions with their counts and the version
 *  in force (the live pages aren't compared: small edits go onto them
 *  without a version). usedAfter: notified users with a connected
 *  agent used on or after the effective date (accepted by continued use,
 *  terms §16). */
export async function termsReport(env: Env, now = Date.now()): Promise<Record<string, unknown>> {
  const versions = await listVersions(env.DB);
  const counts = ((
    await env.DB.prepare(
      `SELECT t.version_id,
              SUM(CASE WHEN t.status = 'accepted' THEN 1 ELSE 0 END) AS accepted,
              SUM(CASE WHEN t.status = 'notified' THEN 1 ELSE 0 END) AS notified,
              SUM(CASE WHEN t.status = 'notified' AND EXISTS (SELECT 1 FROM mcp_grant g WHERE g.user_id = t.user_id AND g.last_used_at >= v.effective_at) THEN 1 ELSE 0 END) AS used_after
         FROM user_terms t JOIN terms_version v ON v.id = t.version_id GROUP BY t.version_id`
    ).all<{ version_id: string; accepted: number; notified: number; used_after: number }>()
  ).results ?? []) as { version_id: string; accepted: number; notified: number; used_after: number }[];
  const byId = new Map(counts.map((c) => [c.version_id, c]));
  const inForce = await versionInForce(env.DB, now);
  // Who the accounts are with now (entity.ts)
  const made = (await env.DB.prepare(`SELECT "createdAt" AS at FROM "user"`).all<{ at: string }>()).results ?? [];
  const bv = made.filter((u) => partyOf(env, u.at, now) === BV).length;
  return {
    inForce: inForce?.id ?? null,
    accounts: { w: made.length - bv, bv },
    versions: versions.map((v) => {
      const c = byId.get(v.id);
      return { ...v, accepted: Number(c?.accepted) || 0, notified: Number(c?.notified) || 0, usedAfter: v.effective_at <= new Date(now).toISOString() ? Number(c?.used_after) || 0 : null };
    })
  };
}
