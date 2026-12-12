// The weekly review: every company should have one. It is a Claude
// scheduled task on the founder's own account (skills/setup-routines,
// skills/weekly-review) whose last step emails the founder this week's
// update with sendWeeklyUpdate. Until that email arrives, OpenPolsia
// reminds the founder to set it up.
//
// How we know it works: a weekly update reached the founder in the last
// FRESH_DAYS (8) days (weekly_review.last_update_at). Nothing else tells a
// scheduled run apart: it calls the tools over the founder's one OpenPolsia
// connection, with the same grant and client name as their chats (mcp_call
// can't tell them apart), and a routine trigger (routine-triggers.ts) is an
// event trigger: having one says nothing about a weekly run. The update
// itself is what the founder needs, so it is the signal: a routine that
// stopped, lost its connector or never ran shows within 8 days. Also
// counted: a sendMail to the founder's own address with the subject
// "Weekly update: ..." (the routine's last step before sendWeeklyUpdate).
//
// sendWeeklyUpdate: to the company owner's own address only (read from D1,
// never an argument), from the company brand's noreply address
// (sendPlatformEmail: "Firmkit <noreply@firmkit.cc>"), subject "Weekly
// update: <company name>"; the model's text is sent as written, with one
// footer line of ours. A text that names a domain bought here in the last
// day is refused (newDomainIn: Spamhaus ZRD would send it to Spam). At
// most UPDATES_PER_DAY per company and UTC day,
// within the platform cap (caps.ts weekly_update_email).
//
// The reminders (sendWeeklyNudges, the daily cron at 07:00 UTC), in the
// company's brand (company.brand): the sender's name, the brand's name in
// the text and its links on the brand's site (firmkit.ai for Firmkit),
// the stop link too. Written per brand, sent as is (textIsData: the
// company's and founder's names are never rewritten). Two kinds:
// - Connect first (connectEmail): a founder without any MCP connection
//   (no mcp_grant, revoked ones included: an account from before the move
//   to MCP) on their newest company, made at any time; at most NUDGE_MAX,
//   stopped by their first connection.
// - The weekly review (nudgeEmail): the founder of a company without a
//   weekly update in the last 8 days, once they have connected.
// Both: one a week, NUDGE_LIFETIME_MAX in all per company, the same stop
// link. The weekly review's: the first on the first run at least 24
// hours after the company was made, then one a week, at most NUDGE_MAX (4)
// since the last weekly update; a weekly update stops them and sets the
// count back to 0; NUDGE_LIFETIME_MAX (8) in all, lapses included. Only
// companies made or used over MCP in the last 30 days, not paused
// (active = 0; none under pricing v3: plan.ts), not eval companies; not founders whose only connections
// are ChatGPT's (the text is about Claude's scheduled tasks; mcp-chatgpt.ts
// isChatGptClient); one reminder per founder a day; never to a founder who clicked the stop link (or their
// mail client's one-click unsubscribe: List-Unsubscribe-Post). Within the
// platform cap (caps.ts weekly_nudge_email). Resend itself drops addresses
// that bounced or complained (its suppression list); OpenPolsia has no
// bounce or complaint webhook of its own.
import { tool } from "ai";
import { z } from "zod/v4";
import { BUILDER_EMAIL } from "./members";
import { reserveDailyCap, reserveDailyLimit } from "./caps";
import { brandOf, brandOfHost, type Brand } from "./brand";
import { sendPlatformEmail } from "../capabilities/email/mail";
import { b64url, sha256Hex, timingSafeEqual } from "./encode";
import { escapeHtml } from "./types";
import type { Env } from "./types";
import type { ToolContext } from "../mcp/tools/context";
import { isChatGptClient } from "../mcp/mcp-chatgpt";
import { NEW_DOMAIN_QUIET_MS } from "../capabilities/domains/domain-setup";

/** A weekly update this recent: the weekly review counts as set up. */
export const FRESH_DAYS = 8;
/** Reminders since the last weekly update (or ever, without one). */
export const NUDGE_MAX = 4;
/** Reminders per company in all, never set back. */
export const NUDGE_LIFETIME_MAX = 8;
/** The first reminder: this long after the company was made. */
export const NUDGE_FIRST_AFTER_MS = 24 * 3600_000;
/** Between reminders: a week (less a few hours: the cron isn't to the second). */
export const NUDGE_EVERY_MS = 7 * 86400_000 - 3 * 3600_000;
/** Only companies made or used over MCP this recently. */
export const NUDGE_ACTIVE_DAYS = 30;
/** Companies one cron run looks at. */
const NUDGE_BATCH = 300;
/** sendWeeklyUpdate calls per company and UTC day (a scheduled run, a Run
 *  now to test it, one more). */
export const UPDATES_PER_DAY = 3;
/** What sendWeeklyUpdate takes. */
export const UPDATE_MAX_CHARS = 8000;
/** The stop link: /weekly-review/stop/<user id>.<signature> */
export const STOP_PATH = "/weekly-review/stop/";
/** What the founder says to Claude to set it up (the setup-routines skill). */
export const SETUP_PHRASE = "set up my weekly review";
/** Where it is explained (public/docs.html), on the brand's site. */
export const docsUrl = (brand: Brand) => `https://${brand.siteDomain}/docs#weekly-review`;

const DAY_MS = 86400_000;
const iso = (ms: number) => new Date(ms).toISOString();

export interface WeeklyReviewState {
  /** A weekly update reached the founder in the last FRESH_DAYS days */
  setUp: boolean;
  lastUpdateAt: string | null;
  updates: number;
  nudges: number;
}

/** The company's weekly review, or null when it can't be read. */
export async function weeklyReviewState(db: D1Database, companyId: string, now = Date.now()): Promise<WeeklyReviewState | null> {
  try {
    const r = await db.prepare(`SELECT last_update_at, updates, nudges FROM weekly_review WHERE company_id = ?`).bind(companyId).first<{ last_update_at: string | null; updates: number; nudges: number }>();
    const last = r?.last_update_at || null;
    return { setUp: !!last && Date.parse(last) > now - FRESH_DAYS * DAY_MS, lastUpdateAt: last, updates: Number(r?.updates) || 0, nudges: Number(r?.nudges) || 0 };
  } catch {
    return null;
  }
}

/** A weekly update reached the founder: the weekly review works, and the
 *  reminders start again from 0 should it stop. */
export async function recordWeeklyUpdate(db: D1Database, companyId: string, now = Date.now()): Promise<void> {
  await db
    .prepare(
      `INSERT INTO weekly_review (company_id, last_update_at, updates, nudges) VALUES (?1, ?2, 1, 0)
       ON CONFLICT(company_id) DO UPDATE SET last_update_at = ?2, updates = updates + 1, nudges = 0`
    )
    .bind(companyId, iso(now))
    .run();
}

/** A deleted company's row goes. */
export async function forgetWeeklyReview(db: D1Database, companyId: string): Promise<void> {
  await db.prepare(`DELETE FROM weekly_review WHERE company_id = ?`).bind(companyId).run();
}

/** The subject of a weekly update (also what counts in sendMail). */
export const updateSubject = (companyName: string) => `Weekly update: ${companyName}`;

/** An older routine's last step: sendMail to the founder's own address
 *  with the weekly update's subject. */
export function isWeeklyUpdateMail(to: string, subject: string, founderEmail: string | null | undefined): boolean {
  const a = String(to || "").trim().toLowerCase();
  const f = String(founderEmail || "").trim().toLowerCase();
  return !!f && (a === f || a.endsWith(`<${f}>`)) && /^\s*weekly update\b/i.test(String(subject || ""));
}

/** A domain of the company bought here less than NEW_DOMAIN_QUIET_MS ago
 *  that the text names (as a link or as text: spam filters read both), with
 *  when it may be named; else null. */
export async function newDomainIn(db: D1Database, companyId: string, text: string, now = Date.now()): Promise<{ domain: string; after: string } | null> {
  const { results } = await db
    .prepare(`SELECT domain, registered_at FROM domain_registration WHERE company_id = ? AND state = 'registered' AND registered_at > ?`)
    .bind(companyId, new Date(now - NEW_DOMAIN_QUIET_MS).toISOString())
    .all<{ domain: string; registered_at: string }>()
    .catch(() => ({ results: [] as { domain: string; registered_at: string }[] }));
  const t = text.toLowerCase();
  const hit = (results || []).find((r) => new RegExp(`(^|[^a-z0-9.-])([a-z0-9-]+\\.)*${r.domain.replace(/\./g, "\\.")}($|[^a-z0-9-])`).test(t));
  return hit ? { domain: hit.domain, after: new Date(Date.parse(hit.registered_at) + NEW_DOMAIN_QUIET_MS).toUTCString().slice(5, 22) + " UTC" } : null;
}

async function ownerOf(db: D1Database, companyId: string) {
  return db
    .prepare(`SELECT u.id AS user_id, u.email AS email, u.name AS user_name, c.name AS company_name, c.brand AS brand FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`)
    .bind(companyId)
    .first<{ user_id: string; email: string | null; user_name: string | null; company_name: string; brand: string | null }>();
}

/** The footer of a weekly update, in the company's brand. */
export function updateFooter(brand: Brand): string {
  return `--\nYour weekly review: a Claude scheduled task on your account. Change or pause it at claude.ai/code/routines. ${brand.name}`;
}

/** sendWeeklyUpdate (MCP): the weekly review's last step. */
export function weeklyUpdateTool(ctx: ToolContext) {
  return tool({
    description:
      `Email the founder this week's update: the last step of the weekly review (a scheduled task; the weekly-review skill). It goes only to the company owner's own address, from the noreply address under the company's brand name, with the subject "Weekly update: <company name>". ` +
      `text: the update in plain text, short: growth first ("Tried X, result Y"), then "You have N things waiting for you" (they decide them by asking Claude for their approvals), the results with last week's numbers next to them, this week's actions, and the website's address. ` +
      `While a weekly update arrives at least every ${FRESH_DAYS} days, the weekly review counts as set up and the founder gets no reminders to set it up. At most ${UPDATES_PER_DAY} a day.`,
    inputSchema: z.object({
      text: z.string().min(20).max(UPDATE_MAX_CHARS).describe("The weekly update, plain text")
    }),
    execute: async ({ text }) => {
      const body = String(text || "").trim();
      if (body.length < 20) return { error: "text: the weekly update itself (plain text)." };
      const owner = await ownerOf(ctx.db, ctx.companyId).catch(() => null);
      if (!owner?.email) return { error: "The company's owner has no email address on their account." };
      const fresh = await newDomainIn(ctx.db, ctx.companyId, body);
      if (fresh) {
        return {
          error: `The update names ${fresh.domain}, registered less than a day ago: spam filters send an email that names a domain that new to Spam. Send it without the domain's name (say "your new domain"), or after ${fresh.after}.`
        };
      }
      const subject = updateSubject(owner.company_name || ctx.companyName);
      // Eval companies: stored as sent, never delivered (as sendMail)
      if (ctx.mailDryRun) {
        await recordWeeklyUpdate(ctx.db, ctx.companyId).catch(() => {});
        return { sent: true, dryRun: true, to: owner.email, subject };
      }
      if (!(await reserveDailyLimit(ctx.db, `weekly_update:${ctx.companyId}`, UPDATES_PER_DAY))) {
        return { error: `${UPDATES_PER_DAY} weekly updates went to the founder today already, the most a day (UTC). Try again tomorrow.` };
      }
      if (!(await reserveDailyCap(ctx.db, "weekly_update_email"))) return { error: "Weekly updates can't be sent right now. Try again tomorrow." };
      const brand = brandOf(owner.brand);
      const sent = await sendPlatformEmail(
        ctx.resendApiKey,
        { to: owner.email, subject, text: `${body}\n\n${updateFooter(brand)}\n`, brand, textIsData: true },
        // The same text again within 24 hours goes out once (a retried call)
        `weekly-update-${ctx.companyId}-${(await sha256Hex(body)).slice(0, 24)}`
      );
      if (!sent) return { error: "The email didn't go out. Try again in a few minutes." };
      await recordWeeklyUpdate(ctx.db, ctx.companyId).catch((e) => console.log("weekly update record failed", String(e).slice(0, 120)));
      return { sent: true, to: owner.email, subject };
    }
  });
}

// ---------- The reminders ----------

async function stopSignature(secret: string, userId: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("weekly-review-stop:" + userId))));
}

/** The founder's stop link, on the brand's site. */
export async function stopUrl(secret: string, userId: string, brand: Brand): Promise<string> {
  return `https://${brand.siteDomain}${STOP_PATH}${encodeURIComponent(userId)}.${await stopSignature(secret, userId)}`;
}

export interface NudgeEmail {
  subject: string;
  text: string;
  html: string;
}

/** The parts both reminders share, as text and as HTML (links behind
 *  their text): a string is a paragraph, { code } a line to paste, a link
 *  part a link line. */
type Part = string | { code: string } | { label: string; url: string };
function render(o: { brand: Brand; firstName: string; parts: Part[]; until: string; n: number; stopUrl: string }): { text: string; html: string } {
  const text = [`Hi ${o.firstName},`, ""];
  const e = escapeHtml;
  const p = (s: string) => `<p style="margin:0 0 14px">${s}</p>`;
  let html = `<div style="font-family:system-ui,-apple-system,sans-serif;font-size:15px;line-height:1.5;color:#222;max-width:520px">` + p(`Hi ${e(o.firstName)},`);
  for (const part of o.parts) {
    if (typeof part === "string") {
      text.push(part, "");
      html += p(e(part));
    } else if ("code" in part) {
      text.push(`  ${part.code}`, "");
      html += `<p style="margin:0 0 14px;padding:10px 14px;background:#f3f3f3;border-radius:6px;font-family:ui-monospace,Menlo,monospace">${e(part.code)}</p>`;
    } else {
      text.push(`${part.label}: ${part.url}`, "");
      html += p(`<a href="${e(part.url)}">${e(part.label)}</a>`);
    }
  }
  text.push(`${o.until} (this is ${o.n} of ${NUDGE_MAX}).`, `Stop these reminders: ${o.stopUrl}`, "", o.brand.name);
  html +=
    `<p style="margin:0 0 14px;color:#666;font-size:13px">${e(o.until)} (this is ${o.n} of ${NUDGE_MAX}). <a href="${e(o.stopUrl)}" style="color:#666">Stop these reminders</a></p>` +
    p(e(o.brand.name)) +
    `</div>`;
  return { text: text.join("\n"), html };
}

/** The weekly review reminder (a connected founder), in the company's
 *  brand. lastUpdateAt: the weekly review ran before and stopped. */
export function nudgeEmail(o: { brand: Brand; firstName: string; companyName: string; n: number; lastUpdateAt: string | null; stopUrl: string }): NudgeEmail {
  const stopped = o.lastUpdateAt ? new Date(o.lastUpdateAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" }) : null;
  const subject = stopped ? `Your weekly review for ${o.companyName} stopped` : `Set up your weekly review for ${o.companyName}`;
  const body = render({
    brand: o.brand,
    firstName: o.firstName,
    parts: [
      stopped
        ? `${o.companyName}'s weekly update hasn't arrived since ${stopped}. The scheduled task in Claude may be paused, or it lost the ${o.brand.name} connector.`
        : `${o.companyName} has no weekly review yet. Once a week, Claude checks your visitors, sign-ups and revenue, and emails you what to do this week.`,
      stopped ? `To set it up again, say this to Claude (with ${o.brand.name} connected):` : `To set it up, say this to Claude (with ${o.brand.name} connected):`,
      { code: SETUP_PHRASE },
      { label: "How it works", url: docsUrl(o.brand) }
    ],
    until: stopped ? "These reminders stop once a weekly update arrives again" : "These reminders stop once your first weekly update arrives",
    n: o.n,
    stopUrl: o.stopUrl
  });
  return { subject, ...body };
}

/** The connector address in the connect reminder, on the brand's site
 *  (?ref=email: the connections it brings are counted as "email",
 *  mcp_grant.ref). */
export const connectUrl = (brand: Brand) => `https://${brand.siteDomain}/mcp?ref=email`;
/** The guides per AI client (pages/guides.ts), on the brand's site. */
export const agentsUrl = (brand: Brand) => `https://${brand.siteDomain}/agents`;

/** The reminder to a founder who never connected an AI (an account from
 *  before OpenPolsia moved to MCP): connect first, in the company's brand. */
export function connectEmail(o: { brand: Brand; firstName: string; companyName: string; n: number; stopUrl: string }): NudgeEmail {
  const body = render({
    brand: o.brand,
    firstName: o.firstName,
    parts: [
      `${o.brand.name} has changed: the dashboard and the built-in AI are gone. You now run ${o.companyName} from your own AI, such as Claude, ChatGPT or Cursor. Your website and documents are still there.`,
      "To connect, add this connector address in your AI:",
      { code: connectUrl(o.brand) },
      { label: "Steps for your AI", url: agentsUrl(o.brand) },
      "Your AI can then change and deploy your website, answer customer email, and check your visitors, sign-ups and payments."
    ],
    until: "These reminders stop once you connect",
    n: o.n,
    stopUrl: o.stopUrl
  });
  return { subject: `Connect ${o.companyName} to your AI`, ...body };
}

interface NudgeRow {
  id: string;
  name: string;
  user_id: string;
  email: string | null;
  user_name: string | null;
  brand: string | null;
  last_update_at: string | null;
  nudges: number | null;
  connect_nudges: number | null;
  last_nudge_at: string | null;
  /** The founder has (or had) an MCP connection */
  connected: number;
}

/** Pause after each send (Resend takes a few requests a second). */
const SEND_PAUSE_MS = 600;

/** The daily run: remind founders who never connected an AI (connect
 *  first), and connected founders whose companies have no working weekly
 *  review. Answers how many reminders went out. */
export async function sendWeeklyNudges(env: Pick<Env, "DB" | "RESEND_API_KEY" | "BETTER_AUTH_SECRET">, now = Date.now(), o: { pauseMs?: number } = {}): Promise<number> {
  if (!env.RESEND_API_KEY || !env.BETTER_AUTH_SECRET) return 0;
  const connected = `EXISTS (SELECT 1 FROM mcp_grant g WHERE g.user_id = c.user_id)`;
  const rows =
    ((
      await env.DB.prepare(
        `SELECT c.id, c.name, c.user_id, c.brand, u.email, u.name AS user_name, w.last_update_at, w.nudges, w.connect_nudges, w.last_nudge_at,
                ${connected} AS connected
         FROM "company" c
         JOIN "user" u ON u.id = c.user_id
         LEFT JOIN weekly_review w ON w.company_id = c.id
         WHERE c.created_at <= ?1
           AND COALESCE(w.total_nudges, 0) < ?7
           AND (w.last_nudge_at IS NULL OR w.last_nudge_at <= ?5)
           AND NOT EXISTS (SELECT 1 FROM weekly_review_stop s WHERE s.user_id = c.user_id)
           AND NOT EXISTS (SELECT 1 FROM eval_company e WHERE e.id = c.id)
           -- Not while Jan builds its first version (start-build.ts WAITING)
           AND NOT (EXISTS (SELECT 1 FROM company_member m JOIN "user" b ON b.id = m.user_id WHERE m.company_id = c.id AND b.email = ?8)
             AND EXISTS (SELECT 1 FROM company_audit a WHERE a.company_id = c.id AND a.action = 'start.build')
             AND NOT EXISTS (SELECT 1 FROM company_audit a WHERE a.company_id = c.id AND a.action = 'start.ready'))
           AND u.email NOT LIKE '%@trial.invalid'
           AND (
             (${connected}
               AND (c.created_at >= ?2 OR c.last_used_at >= ?2)
               AND (w.last_update_at IS NULL OR w.last_update_at < ?3)
               AND COALESCE(w.nudges, 0) < ?4)
             OR
             (NOT ${connected}
               AND COALESCE(w.connect_nudges, 0) < ?4
               AND c.id = (SELECT c2.id FROM "company" c2 WHERE c2.user_id = c.user_id ORDER BY c2.created_at DESC, c2.id DESC LIMIT 1))
           )
         ORDER BY c.created_at
         LIMIT ?6`
      )
        .bind(iso(now - NUDGE_FIRST_AFTER_MS), iso(now - NUDGE_ACTIVE_DAYS * DAY_MS), iso(now - FRESH_DAYS * DAY_MS), NUDGE_MAX, iso(now - NUDGE_EVERY_MS), NUDGE_BATCH, NUDGE_LIFETIME_MAX, BUILDER_EMAIL)
        .all<NudgeRow>()
    ).results ?? []) as NudgeRow[];
  let sent = 0;
  for (const r of rows) {
    try {
      if (await nudgeOne(env, r, now)) {
        sent++;
        await new Promise((res) => setTimeout(res, o.pauseMs ?? SEND_PAUSE_MS));
      }
    } catch (e) {
      console.log("weekly review reminder failed", String((e as Error)?.message || e).slice(0, 160));
    }
  }
  return sent;
}

async function nudgeOne(env: Pick<Env, "DB" | "RESEND_API_KEY" | "BETTER_AUTH_SECRET">, r: NudgeRow, now: number): Promise<boolean> {
  if (!r.email) return false;
  const connect = !Number(r.connected);
  // The weekly review reminder is about Claude's scheduled tasks
  if (!connect && (await onlyChatGpt(env.DB, r.user_id))) return false;
  const at = iso(now);
  // Each track counts its own (at most 4 each); both count in the lifetime total
  const col = connect ? "connect_nudges" : "nudges";
  const had = Number(connect ? r.connect_nudges : r.nudges) || 0;
  // Claim this reminder first (one UPDATE: two runs at once send one); it
  // is given back when nothing goes out
  const claimed = await env.DB.prepare(
    `INSERT INTO weekly_review (company_id, ${col}, last_nudge_at, total_nudges) VALUES (?1, 1, ?2, 1)
     ON CONFLICT(company_id) DO UPDATE SET ${col} = ${col} + 1, total_nudges = total_nudges + 1, last_nudge_at = ?2
       WHERE weekly_review.${col} = ?3 AND weekly_review.last_nudge_at IS ?4 AND weekly_review.total_nudges < ?6
         AND (weekly_review.last_update_at IS NULL OR weekly_review.last_update_at < ?5)
     RETURNING ${col} AS n`
  )
    .bind(r.id, at, had, r.last_nudge_at, iso(now - FRESH_DAYS * DAY_MS), NUDGE_LIFETIME_MAX)
    .first<{ n: number }>();
  if (!claimed) return false;
  let ok = false;
  try {
    // One a day per founder (several companies: the next on the next days),
    // within the platform's cap
    if (!(await reserveDailyLimit(env.DB, `weekly_nudge_user:${r.user_id}`, 1))) return false;
    if (!(await reserveDailyCap(env.DB, "weekly_nudge_email"))) return false;
    const brand = brandOf(r.brand);
    const stop = await stopUrl(env.BETTER_AUTH_SECRET, r.user_id, brand);
    const who = { brand, firstName: (r.user_name || "").trim().split(/\s+/)[0] || "there", companyName: r.name, n: Number(claimed.n) || had + 1, stopUrl: stop };
    const mail = connect ? connectEmail(who) : nudgeEmail({ ...who, lastUpdateAt: r.last_update_at });
    ok = await sendPlatformEmail(
      env.RESEND_API_KEY,
      // Already in the brand: sent as is (the company's name is never rewritten)
      { to: r.email, subject: mail.subject, text: mail.text, html: mail.html, brand, textIsData: true, headers: { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } },
      `${connect ? "connect" : "weekly"}-nudge-${r.id}-${at.slice(0, 10)}`
    );
    return ok;
  } finally {
    if (!ok) {
      await env.DB.prepare(`UPDATE weekly_review SET ${col} = ${col} - 1, total_nudges = total_nudges - 1, last_nudge_at = ?1 WHERE company_id = ?2 AND last_nudge_at = ?3`)
        .bind(r.last_nudge_at, r.id, at)
        .run()
        .catch(() => {});
    }
  }
}

/** The founder's live connections are all ChatGPT's (none at all: not). */
async function onlyChatGpt(db: D1Database, userId: string): Promise<boolean> {
  const grants = ((await db.prepare(`SELECT client_id, client_name FROM mcp_grant WHERE user_id = ? AND revoked_at IS NULL`).bind(userId).all<{ client_id: string; client_name: string }>()).results ?? []) as {
    client_id: string;
    client_name: string;
  }[];
  return grants.length > 0 && grants.every((g) => isChatGptClient(g));
}

/** The founder clicked the stop link (GET), or their mail client's
 *  one-click unsubscribe (POST): no more reminders, for any company of
 *  theirs. The link is the key (signed with BETTER_AUTH_SECRET); nothing
 *  else changes. */
export async function handleWeeklyReviewStop(request: Request, env: Pick<Env, "DB" | "BETTER_AUTH_SECRET">, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  const brand = brandOfHost(url.hostname);
  const page = (status: number, title: string, line: string) =>
    new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(brand.name)}</title></head>` +
        `<body style="font-family:system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 16px;color:#222"><h1 style="font-size:22px">${escapeHtml(title)}</h1><p style="color:#555">${escapeHtml(line)}</p></body></html>`,
      { status, headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } }
    );
  const token = url.pathname.slice(STOP_PATH.length);
  const dot = token.lastIndexOf(".");
  let userId = "";
  try {
    userId = dot > 0 ? decodeURIComponent(token.slice(0, dot)) : "";
  } catch {}
  if (!userId || userId.length > 200 || !env.BETTER_AUTH_SECRET || !timingSafeEqual(token.slice(dot + 1), await stopSignature(env.BETTER_AUTH_SECRET, userId))) {
    return page(404, "Link not valid", "This stop link isn't valid. Copy the whole link from the email.");
  }
  await env.DB.prepare(`INSERT INTO weekly_review_stop (user_id, at) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING`).bind(userId, new Date().toISOString()).run();
  return page(200, "Stopped", "You won't get reminders about the weekly review again.");
}
