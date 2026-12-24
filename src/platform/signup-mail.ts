// "You got your first sign-up": when a company's live site saves its first
// sign-up, its owner hears it at once (Jan, 16 Dec 2026). That is the only
// email: the daily ideas report the sign-ups after it (Jan, 24 Dec 2026;
// skills/setup-routines). It ends with one next step: a link that opens
// their own AI to write to them (NEXT_PATH, as the follow link of
// owner-mail.ts). No visitor's address or words are in the email: the AI
// reads them (queryAppDb, whoami).
//
// Counted: every new sign-up a live app saves (apps.ts onSignup, production
// only): a form on a site served from files (static-signups.ts, also the old
// builders' forms pointed at /signup, old-forms.ts) and a worker app's
// handleSignup. A repeat of the same address is no new one.
//
// The first is the company's first ever: when signup_mail has no row yet,
// the company object counts every live app's sign-ups (noteSignup's count);
// a company that had some before these emails began gets no email. A row
// means the company is done, unless its count failed or its first email
// didn't go (recount): the hourly cron asks again (retrySignupFirsts), and
// pending holds how many came meanwhile, for that first email.
//
// The stop link in the emails sent before 24 Dec (STOP_PATH) and
// updateCompany signupMail answer that these emails have ended. An owner
// who stopped them then (signup_mail.off_by, migration 0168) still gets none.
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
import { companyDo } from "./company-region";

export const NEXT_PATH = "/signups/next/";
export const STOP_PATH = "/signups/stop/";
/** Companies a cron run asks again at most */
const PER_RUN = 100;
/** What updateCompany signupMail answers now (its parameter stays until the store freeze ends) */
export const SIGNUP_MAIL_ENDED = "Nothing to change: we email the founder only about the company's first sign-up; their daily ideas report the sign-ups after it.";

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

/** /signups/stop/<company>.<signature>, in the emails sent before 24 Dec:
 *  they have ended (also a mail app's one-click POST) */
export async function handleSignupStop(request: Request, env: Pick<Env, "DB" | "BETTER_AUTH_SECRET">, url: URL): Promise<Response> {
  if (!["GET", "HEAD", "POST"].includes(request.method)) return new Response("Method not allowed", { status: 405, headers: { ...HEADERS, Allow: "GET, HEAD, POST" } });
  const c = await linked(env, url, STOP_PATH, "stop");
  if (!c) return gone();
  const brand = brandOfHost(url.hostname);
  const lang = langOf(request);
  const s = stringsOf(lang).signupMail;
  return page(brand, langTag(lang), 200, s.ended, `<p>${escapeHtml(fill(s.endedLine, { company: c.name }))}</p>`);
}

// ---------- The emails ----------

export interface SignupEmail {
  subject: string;
  text: string;
  next: string;
}

/** The company's first sign-ups (n of them: more came while it waited).
 *  No stop link: there is no next email to stop */
export function signupEmail(o: { brand: Brand; company: string; n: number; next: string }): SignupEmail {
  const company = oneLine(o.company).slice(0, 100) || "your company";
  const n = Math.max(1, o.n);
  const subject = n === 1 ? "You got your first sign-up" : "You got your first sign-ups";
  const line = `${n === 1 ? "Someone" : `${n} people`} signed up on ${company}'s website: your first sign-up${n === 1 ? "" : "s"}. Write to them today, while they still remember you.`;
  return { subject, text: [line, "", `Write to them with ${o.brand.name}: ${o.next}`].join("\n"), next: o.next };
}

/** "sent"; "off" (the owner of now stopped these before 24 Dec, also
 *  while a retry waited) and "no address" (no confirmed one): nothing to
 *  try again; "failed" (the day's cap, the mail provider): try again */
async function send(env: MailEnv, c: Owned, n: number, key: string): Promise<"sent" | "off" | "no address" | "failed"> {
  if (await env.DB.prepare(`SELECT 1 AS x FROM signup_mail WHERE company_id = ? AND off_by = ?`).bind(c.id, c.user_id).first()) return "off";
  if (!c.verified || !c.email) return "no address";
  if (!(await reserveDailyCap(env.DB, "signup_mail"))) {
    console.error("signup mail: the day's cap for all companies is reached");
    return "failed";
  }
  const brand = brandOf(c.brand);
  const e = signupEmail({ brand, company: c.name, n, next: await nextUrl(env.BETTER_AUTH_SECRET, c, brand) });
  const ok = await sendPlatformEmail(
    env.RESEND_API_KEY,
    {
      to: c.email,
      brand,
      subject: e.subject,
      text: e.text,
      // The company's name is the founder's own: never in our brand's words
      textIsData: true,
      look: { links: [{ url: e.next, words: `Write to them with ${brand.name}`, button: `Write to them with ${brand.name}` }] }
    },
    key
  );
  return ok ? "sent" : "failed";
}

// ---------- When a sign-up is saved ----------

/** A live app of the company saved a new sign-up (company-do.ts onSignup),
 *  or (retry) the hourly cron asks again for a company whose count failed
 *  or whose first email didn't go (signup_mail.recount). count: every live
 *  sign-up of the company now, asked only when this is the first we hear
 *  of; when it fails, nothing is sent and the next hour tries again. What
 *  happened, for the log. */
export async function noteSignup(env: MailEnv, companyId: string, count: () => Promise<number>, now = Date.now(), retry = false): Promise<string> {
  const db = env.DB;
  let seen = 1;
  try {
    if (!retry) {
      // A row: its first is behind it, unless it waits for the next hour (then one more for that email)
      const r = await db.prepare(`UPDATE signup_mail SET pending = pending + recount WHERE company_id = ? RETURNING recount`).bind(companyId).first<{ recount: number }>();
      if (r) return r.recount ? "counted: for the first email" : "not the first: no email";
    } else {
      const r = await db.prepare(`SELECT pending FROM signup_mail WHERE company_id = ? AND recount = 1`).bind(companyId).first<{ pending: number }>();
      if (!r) return "nothing to try again";
      seen = Math.max(1, r.pending);
    }
  } catch (e) {
    if (notYet(e)) return "not yet";
    throw e;
  }
  // The first we hear of: this company's first sign-up, or one of many from before
  let total: number;
  try {
    total = await count();
  } catch (e) {
    console.error("signup mail: sign-ups not counted", String(e).slice(0, 120));
    if (!retry) await db.prepare(`INSERT INTO signup_mail (company_id, sent_at, pending, recount) VALUES (?, '', 1, 1) ON CONFLICT(company_id) DO UPDATE SET pending = pending + recount`).bind(companyId).run();
    return "not counted: again next hour";
  }
  const at = new Date(now).toISOString();
  if (total > seen) {
    if (retry) await db.prepare(`UPDATE signup_mail SET recount = 0, pending = 0 WHERE company_id = ?`).bind(companyId).run();
    else await db.prepare(`INSERT INTO signup_mail (company_id, sent_at) VALUES (?, '') ON CONFLICT(company_id) DO NOTHING`).bind(companyId).run();
    return "had sign-ups before: no email";
  }
  const claimed = retry
    ? await db.prepare(`UPDATE signup_mail SET recount = 0, first_at = ?1, sent_at = ?1, pending = 0 WHERE company_id = ?2 AND recount = 1 AND pending = ?3 RETURNING company_id`).bind(at, companyId, seen).first()
    : await db.prepare(`INSERT INTO signup_mail (company_id, first_at, sent_at) VALUES (?1, ?2, ?2) ON CONFLICT(company_id) DO NOTHING RETURNING company_id`).bind(companyId, at).first();
  if (!claimed) {
    if (!retry) await db.prepare(`UPDATE signup_mail SET pending = pending + recount WHERE company_id = ?`).bind(companyId).run();
    return "counted";
  }
  const c = await owned(db, companyId);
  if (!c) return "no company";
  const out = await send(env, c, seen, `signup-first-${companyId}`);
  // Not sent: the count waits, and the next hour tries the first email again
  if (out === "failed") await db.prepare(`UPDATE signup_mail SET recount = 1, first_at = NULL, sent_at = '', pending = pending + ? WHERE company_id = ?`).bind(seen, companyId).run();
  return `first: ${out}`;
}

/** Hourly: the companies whose count failed or whose first email didn't go,
 *  asked again in their own object (company-do.ts signupMailRetry) */
export async function retrySignupFirsts(env: Pick<Env, "DB" | "COMPANY_DO">): Promise<number> {
  let rows: { company_id: string }[];
  try {
    rows = (await env.DB.prepare(`SELECT company_id FROM signup_mail WHERE recount = 1 LIMIT ?`).bind(PER_RUN).all<{ company_id: string }>()).results ?? [];
  } catch (e) {
    if (notYet(e)) return 0;
    throw e;
  }
  for (const r of rows) {
    const stub = companyDo(env, r.company_id) as unknown as { signupMailRetry(): Promise<void> };
    await stub.signupMailRetry().catch((e) => console.error("signup mail retry failed", String(e).slice(0, 120)));
  }
  return rows.length;
}

/** Every live app's sign-ups (apps.ts signupSummary: its own database and
 *  those saved while it was served as files) */
export async function liveSignupTotal(sql: { exec(q: string, ...a: unknown[]): Iterable<unknown> }, summary: (app: string) => Promise<{ total: number } | null>): Promise<number> {
  let total = 0;
  // (a summary that fails fails the count: no "first" on a guess)
  for (const a of [...sql.exec("SELECT name FROM app WHERE production_version IS NOT NULL")] as { name: string }[]) total += (await summary(a.name))?.total ?? 0;
  return total;
}
