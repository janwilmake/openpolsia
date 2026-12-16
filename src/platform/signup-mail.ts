// "You got your first sign-up": when a company's live site saves its first
// sign-up, its owner hears it at once; after that at most one email a day,
// with how many came since the last one (Jan, 16 Dec 2026). Each ends with
// one next step: a link that opens their own AI to write to them
// (NEXT_PATH, as the follow link of owner-mail.ts). No visitor's address or
// words are in the email: the AI reads them (queryAppDb, whoami).
//
// Counted: every new sign-up a live app saves (apps.ts onSignup, production
// only): a form on a site served from files (static-signups.ts, also the old
// builders' forms pointed at /signup, old-forms.ts) and a worker app's
// handleSignup. A repeat of the same address is no new one.
//
// The first is the company's first ever: when signup_mail has no row yet,
// the company object counts every live app's sign-ups (noteSignup's count);
// a company that had some before these emails began gets the summary, not
// "first". The summary goes from the hourly cron once 24 hours passed since
// the last email (sendSignupSummaries).
//
// Off by the link in each (signed for that company and owner; a GET only
// shows the button, a mail app's one-click POST works), and off or on again
// by the owner on the company's page or through their AI (updateCompany
// signupMail), as forwarding (owner-mail.ts). signup_mail.off_by is the owner
// who stopped them (migration 0168), so a next owner starts with them on.
import { recordAudit, type AuditActorKind } from "./audit";
import { brandOf, brandOfHost, type Brand } from "./brand";
import { reserveDailyCap } from "./caps";
import { oneLine } from "./ideas/email";
import { fill, langOf, langTag, stringsOf } from "./strings";
import { timingSafeEqual } from "./encode";
import { escapeHtml, type Env } from "./types";
import { connectedClients } from "../mcp/mcp-clients";
import { clientLabel } from "./connect-welcome";
import { sendPlatformEmail } from "../capabilities/email/mail";
// (last: ideas/links.ts loaded first starts mcp.ts before ideas.ts, as owner-mail.ts avoids too)
import { gone, HEADERS, openInAi, page, signed } from "./ideas/links";

export const NEXT_PATH = "/signups/next/";
export const STOP_PATH = "/signups/stop/";
/** The least time between two emails to one company */
export const SUMMARY_GAP_MS = 24 * 3600_000;
/** Summaries a cron run sends at most */
const PER_RUN = 100;

type MailEnv = Pick<Env, "DB" | "RESEND_API_KEY" | "BETTER_AUTH_SECRET">;

interface Owned {
  id: string;
  slug: string;
  name: string;
  brand: string | null;
  user_id: string;
  email: string | null;
  verified: number | null;
}
const notYet = (e: unknown) => /no such (table|column)/i.test(String((e as Error)?.message ?? e));

async function owned(db: D1Database, companyId: string): Promise<Owned | null> {
  return db
    .prepare(`SELECT c.id, c.slug, c.name, c.brand, c.user_id, lower(u.email) AS email, u.emailVerified AS verified FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`)
    .bind(companyId)
    .first<Owned>();
}

// ---------- The links ----------

const proof = (secret: string, what: "next" | "stop", c: Pick<Owned, "id" | "user_id">) => signed(secret, `signup-mail-${what}:${c.id}:${c.user_id}`);
export const nextUrl = async (secret: string, c: Pick<Owned, "id" | "user_id">, brand: Brand) => `https://${brand.siteDomain}${NEXT_PATH}${encodeURIComponent(c.id)}.${await proof(secret, "next", c)}`;
export const stopUrl = async (secret: string, c: Pick<Owned, "id" | "user_id">, brand: Brand) => `https://${brand.siteDomain}${STOP_PATH}${encodeURIComponent(c.id)}.${await proof(secret, "stop", c)}`;

async function linked(env: Pick<Env, "DB" | "BETTER_AUTH_SECRET">, url: URL, path: string, what: "next" | "stop"): Promise<Owned | null> {
  const m = url.pathname.slice(path.length).match(/^([A-Za-z0-9-]{1,64})\.([A-Za-z0-9_-]{43})$/);
  const c = m && env.BETTER_AUTH_SECRET ? await owned(env.DB, m[1]) : null;
  return m && c && timingSafeEqual(m[2], await proof(env.BETTER_AUTH_SECRET, what, c)) ? c : null;
}

/** /signups/next/<company>.<signature>: their AI, to write to the new sign-ups */
export async function handleSignupNext(request: Request, env: Pick<Env, "DB" | "BETTER_AUTH_SECRET">, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { ...HEADERS, Allow: "GET, HEAD" } });
  const c = await linked(env, url, NEXT_PATH, "next");
  if (!c) return gone();
  const [ai] = await connectedClients(env.DB, c.user_id);
  if (!ai) return new Response(null, { status: 302, headers: { ...HEADERS, Location: `${url.origin}/start/ai` } });
  const brand = brandOfHost(url.hostname);
  const lang = langOf(request);
  const name = clientLabel(ai.name);
  return openInAi(request, { brand, lang, ai: ai.ref, message: fill(stringsOf(lang).signupMail.next, { brand: brand.name, company: c.slug }), ...(name === "your AI" ? {} : { name }) });
}

/** /signups/stop/<company>.<signature> */
export async function handleSignupStop(request: Request, env: Pick<Env, "DB" | "BETTER_AUTH_SECRET">, url: URL): Promise<Response> {
  if (!["GET", "HEAD", "POST"].includes(request.method)) return new Response("Method not allowed", { status: 405, headers: { ...HEADERS, Allow: "GET, HEAD, POST" } });
  const c = await linked(env, url, STOP_PATH, "stop");
  if (!c) return gone();
  const brand = brandOfHost(url.hostname);
  const lang = langOf(request);
  const s = stringsOf(lang).signupMail;
  if (request.method !== "POST") return page(brand, langTag(lang), 200, fill(s.stopAsk, { company: c.name }), `<form method="post"><button>${escapeHtml(s.stopNow)}</button></form>`);
  const out = await setSignupMail(env.DB, c.id, false, { kind: "user", userId: c.user_id, label: c.email, via: "email link" });
  if ("error" in out) return gone();
  return page(brand, langTag(lang), 200, s.stopped, `<p>${escapeHtml(s.stoppedLine)}</p>`);
}

// ---------- The switch ----------

/** On or off for the company's owner of now; null: before migration 0168 */
export async function signupMailSwitch(db: D1Database, companyId: string): Promise<{ on: boolean } | null> {
  try {
    const r = await db.prepare(`SELECT c.user_id, s.off_by FROM "company" c LEFT JOIN signup_mail s ON s.company_id = c.id WHERE c.id = ?`).bind(companyId).first<{ user_id: string; off_by: string | null }>();
    return r ? { on: r.off_by !== r.user_id } : null;
  } catch (e) {
    if (notYet(e)) return null;
    throw e;
  }
}

/** Turn them on or off for the company's owner (the caller checked that it
 *  is them). On without a row adds none: the first sign-up still gets its
 *  "first" email */
export async function setSignupMail(db: D1Database, companyId: string, on: boolean, who: { kind: AuditActorKind; userId: string | null; label?: string | null; via: string }): Promise<{ on: boolean } | { error: string }> {
  const now = await signupMailSwitch(db, companyId);
  if (!now) return { error: "This setting isn't available yet. Try again later." };
  if (now.on !== on) {
    // (a row only the stop made, before any sign-up, goes: the first still gets its "first")
    if (on) await db.batch([db.prepare(`DELETE FROM signup_mail WHERE company_id = ?1 AND first_at IS NULL AND sent_at = '' AND pending = 0`).bind(companyId), db.prepare(`UPDATE signup_mail SET off_by = NULL WHERE company_id = ?`).bind(companyId)]);
    else await db.prepare(`INSERT INTO signup_mail (company_id, sent_at, off_by) SELECT id, '', user_id FROM "company" WHERE id = ?1 ON CONFLICT(company_id) DO UPDATE SET off_by = excluded.off_by`).bind(companyId).run();
    await recordAudit(db, { companyId, kind: who.kind, actorId: who.userId, label: who.label ?? null, via: who.via, action: "company.signupMail", detail: on ? "on" : "off" });
  }
  return { on };
}

// ---------- The emails ----------

export interface SignupEmail {
  subject: string;
  text: string;
  next: string;
  stop: string;
}

/** The first sign-up (n 0), or n since the last email */
export function signupEmail(o: { brand: Brand; company: string; n: number; next: string; stop: string }): SignupEmail {
  const company = oneLine(o.company).slice(0, 100) || "your company";
  const write = `Write to them with ${o.brand.name}`;
  const lines =
    o.n === 0
      ? { subject: "You got your first sign-up", line: `Someone signed up on ${company}'s website: your first sign-up. Write to them today, while they still remember you.` }
      : {
          subject: `${o.n} new sign-up${o.n === 1 ? "" : "s"} in ${company}`,
          line: `${o.n === 1 ? "One more person" : `${o.n} more people`} signed up on ${company}'s website since our last email.`
        };
  return { subject: lines.subject, text: [lines.line, "", `${write}: ${o.next}`, "", `Stop these emails: ${o.stop}`].join("\n"), next: o.next, stop: o.stop };
}

async function send(env: MailEnv, c: Owned, n: number, key: string): Promise<boolean> {
  if (!c.verified || !c.email) return false;
  if (!(await reserveDailyCap(env.DB, "signup_mail"))) {
    console.error("signup mail: the day's cap for all companies is reached");
    return false;
  }
  const brand = brandOf(c.brand);
  const m = signupEmail({ brand, company: c.name, n, next: await nextUrl(env.BETTER_AUTH_SECRET, c, brand), stop: await stopUrl(env.BETTER_AUTH_SECRET, c, brand) });
  return sendPlatformEmail(
    env.RESEND_API_KEY,
    {
      to: c.email,
      brand,
      subject: m.subject,
      text: m.text,
      // The company's name is the founder's own: never in our brand's words
      textIsData: true,
      look: { links: [{ url: m.next, words: `Write to them with ${brand.name}`, button: `Write to them with ${brand.name}` }, { url: m.stop, words: "Stop these emails" }] },
      headers: { "List-Unsubscribe": `<${m.stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
    },
    key
  );
}

// ---------- When a sign-up is saved ----------

/** A live app of the company saved a new sign-up (company-do.ts onSignup).
 *  count: every live sign-up of the company now, asked only when this is
 *  the first we hear of. What happened, for the log. */
export async function noteSignup(env: MailEnv, companyId: string, count: () => Promise<number>, now = Date.now()): Promise<string> {
  const db = env.DB;
  try {
    const more = await db.prepare(`UPDATE signup_mail SET pending = pending + 1 WHERE company_id = ? RETURNING off_by`).bind(companyId).first<{ off_by: string | null }>();
    if (more) return "counted";
  } catch (e) {
    if (notYet(e)) return "not yet";
    throw e;
  }
  // The first we hear of: this company's first sign-up, or one of many from before
  const total = await count();
  const at = new Date(now).toISOString();
  if (total > 1) {
    await db.prepare(`INSERT INTO signup_mail (company_id, sent_at, pending) VALUES (?, '', 1) ON CONFLICT(company_id) DO UPDATE SET pending = pending + 1`).bind(companyId).run();
    return "had sign-ups before: in the next summary";
  }
  const first = await db.prepare(`INSERT INTO signup_mail (company_id, first_at, sent_at) VALUES (?1, ?2, ?2) ON CONFLICT(company_id) DO NOTHING RETURNING company_id`).bind(companyId, at).first();
  if (!first) {
    await db.prepare(`UPDATE signup_mail SET pending = pending + 1 WHERE company_id = ?`).bind(companyId).run();
    return "counted";
  }
  const c = await owned(db, companyId);
  if (!c) return "no company";
  return (await send(env, c, 0, `signup-first-${companyId}`)) ? "first: sent" : "first: not sent";
}

/** Hourly: one email per company with sign-ups since its last one, 24 hours on */
export async function sendSignupSummaries(env: MailEnv, now = Date.now()): Promise<number> {
  const before = new Date(now - SUMMARY_GAP_MS).toISOString();
  let rows: { company_id: string; pending: number; sent_at: string }[];
  try {
    rows =
      (
        await env.DB.prepare(
          `SELECT s.company_id, s.pending, s.sent_at FROM signup_mail s JOIN "company" c ON c.id = s.company_id
            WHERE s.pending > 0 AND s.sent_at <= ? AND (s.off_by IS NULL OR s.off_by != c.user_id) ORDER BY s.sent_at LIMIT ?`
        )
          .bind(before, PER_RUN)
          .all<{ company_id: string; pending: number; sent_at: string }>()
      ).results ?? [];
  } catch (e) {
    if (notYet(e)) return 0;
    throw e;
  }
  let sent = 0;
  const at = new Date(now).toISOString();
  for (const r of rows) {
    // Taken by this run only (another run, or a sign-up just now, changes the row)
    const took = await env.DB.prepare(`UPDATE signup_mail SET pending = 0, sent_at = ? WHERE company_id = ? AND pending = ? AND sent_at = ? RETURNING company_id`)
      .bind(at, r.company_id, r.pending, r.sent_at)
      .first();
    if (!took) continue;
    const c = await owned(env.DB, r.company_id);
    if (c && (await send(env, c, r.pending, `signup-summary-${r.company_id}-${at}`))) sent++;
  }
  return sent;
}

/** Every live app's sign-ups (apps.ts signupSummary: its own database and
 *  those saved while it was served as files) */
export async function liveSignupTotal(sql: { exec(q: string, ...a: unknown[]): Iterable<unknown> }, summary: (app: string) => Promise<{ total: number } | null>): Promise<number> {
  let total = 0;
  for (const a of [...sql.exec("SELECT name FROM app WHERE production_version IS NOT NULL")] as { name: string }[]) total += (await summary(a.name).catch(() => null))?.total ?? 0;
  return total;
}
