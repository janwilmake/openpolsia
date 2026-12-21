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
import { companyDo } from "./company-region";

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

/** The first sign-ups (first: n of them, the company's first), or n since
 *  the last email (since: false when none went yet: a company that had
 *  sign-ups before these emails began) */
export function signupEmail(o: { brand: Brand; company: string; n: number; first?: boolean; since?: boolean; next: string; stop: string }): SignupEmail {
  const company = oneLine(o.company).slice(0, 100) || "your company";
  const write = `Write to them with ${o.brand.name}`;
  const n = Math.max(1, o.n);
  const lines = o.first
    ? {
        subject: n === 1 ? "You got your first sign-up" : "You got your first sign-ups",
        line: `${n === 1 ? "Someone" : `${n} people`} signed up on ${company}'s website: your first sign-up${n === 1 ? "" : "s"}. Write to them today, while they still remember you.`
      }
    : {
        subject: `${n} new sign-up${n === 1 ? "" : "s"} in ${company}`,
        line: o.since === false ? `${n === 1 ? "One person" : `${n} people`} signed up on ${company}'s website.` : `${n === 1 ? "One more person" : `${n} more people`} signed up on ${company}'s website since our last email.`
      };
  return { subject: lines.subject, text: [lines.line, "", `${write}: ${o.next}`, "", `Stop these emails: ${o.stop}`].join("\n"), next: o.next, stop: o.stop };
}

/** "sent"; "off" (the owner of now stopped these, also while a retry
 *  waited) and "no address" (no confirmed one): nothing to try again;
 *  "failed" (the day's cap, the mail provider): try again */
async function send(env: MailEnv, c: Owned, m: { n: number; first?: boolean; since?: boolean }, key: string): Promise<"sent" | "off" | "no address" | "failed"> {
  if (await env.DB.prepare(`SELECT 1 AS x FROM signup_mail WHERE company_id = ? AND off_by = ?`).bind(c.id, c.user_id).first()) return "off";
  if (!c.verified || !c.email) return "no address";
  if (!(await reserveDailyCap(env.DB, "signup_mail"))) {
    console.error("signup mail: the day's cap for all companies is reached");
    return "failed";
  }
  const brand = brandOf(c.brand);
  const e = signupEmail({ brand, company: c.name, ...m, next: await nextUrl(env.BETTER_AUTH_SECRET, c, brand), stop: await stopUrl(env.BETTER_AUTH_SECRET, c, brand) });
  const ok = await sendPlatformEmail(
    env.RESEND_API_KEY,
    {
      to: c.email,
      brand,
      subject: e.subject,
      text: e.text,
      // The company's name is the founder's own: never in our brand's words
      textIsData: true,
      look: { links: [{ url: e.next, words: `Write to them with ${brand.name}`, button: `Write to them with ${brand.name}` }, { url: e.stop, words: "Stop these emails" }] },
      headers: { "List-Unsubscribe": `<${e.stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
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
      const more = await db.prepare(`UPDATE signup_mail SET pending = pending + 1 WHERE company_id = ? RETURNING company_id`).bind(companyId).first();
      if (more) return "counted";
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
    if (!retry) await db.prepare(`INSERT INTO signup_mail (company_id, sent_at, pending, recount) VALUES (?, '', 1, 1) ON CONFLICT(company_id) DO UPDATE SET pending = pending + 1`).bind(companyId).run();
    return "not counted: again next hour";
  }
  const at = new Date(now).toISOString();
  if (total > seen) {
    if (retry) await db.prepare(`UPDATE signup_mail SET recount = 0 WHERE company_id = ?`).bind(companyId).run();
    else await db.prepare(`INSERT INTO signup_mail (company_id, sent_at, pending) VALUES (?, '', 1) ON CONFLICT(company_id) DO UPDATE SET pending = pending + 1`).bind(companyId).run();
    return "had sign-ups before: in the next summary";
  }
  const claimed = retry
    ? await db.prepare(`UPDATE signup_mail SET recount = 0, first_at = ?1, sent_at = ?1, pending = 0 WHERE company_id = ?2 AND recount = 1 AND pending = ?3 RETURNING company_id`).bind(at, companyId, seen).first()
    : await db.prepare(`INSERT INTO signup_mail (company_id, first_at, sent_at) VALUES (?1, ?2, ?2) ON CONFLICT(company_id) DO NOTHING RETURNING company_id`).bind(companyId, at).first();
  if (!claimed) {
    if (!retry) await db.prepare(`UPDATE signup_mail SET pending = pending + 1 WHERE company_id = ?`).bind(companyId).run();
    return "counted";
  }
  const c = await owned(db, companyId);
  if (!c) return "no company";
  const out = await send(env, c, { n: seen, first: true }, `signup-first-${companyId}`);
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

/** Hourly: one email per company with sign-ups since its last one, 24 hours on */
export async function sendSignupSummaries(env: MailEnv, now = Date.now()): Promise<number> {
  const before = new Date(now - SUMMARY_GAP_MS).toISOString();
  let rows: { company_id: string; pending: number; sent_at: string }[];
  try {
    rows =
      (
        await env.DB.prepare(
          `SELECT s.company_id, s.pending, s.sent_at FROM signup_mail s JOIN "company" c ON c.id = s.company_id
            WHERE s.pending > 0 AND s.recount = 0 AND s.sent_at <= ? AND (s.off_by IS NULL OR s.off_by != c.user_id) ORDER BY s.sent_at LIMIT ?`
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
    const out = c ? await send(env, c, { n: r.pending, since: r.sent_at !== "" }, `signup-summary-${r.company_id}-${at}`) : "no address";
    if (out === "sent") sent++;
    // Not sent: the count waits for the next hour, as it was
    else if (out === "failed") await env.DB.prepare(`UPDATE signup_mail SET pending = pending + ?, sent_at = ? WHERE company_id = ? AND sent_at = ?`).bind(r.pending, r.sent_at, r.company_id, at).run();
  }
  return sent;
}

/** Every live app's sign-ups (apps.ts signupSummary: its own database and
 *  those saved while it was served as files) */
export async function liveSignupTotal(sql: { exec(q: string, ...a: unknown[]): Iterable<unknown> }, summary: (app: string) => Promise<{ total: number } | null>): Promise<number> {
  let total = 0;
  // (a summary that fails fails the count: no "first" on a guess)
  for (const a of [...sql.exec("SELECT name FROM app WHERE production_version IS NOT NULL")] as { name: string }[]) total += (await summary(a.name))?.total ?? 0;
  return total;
}
