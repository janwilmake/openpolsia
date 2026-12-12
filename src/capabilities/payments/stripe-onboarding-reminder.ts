// A reminder when a company's live Stripe onboarding is unfinished (Jan,
// 8 Dec 2026; like the domain's "stuck after 48 hours" email,
// domain-setup.ts). The daily cron (07:00 UTC):
//
// - Who: live accounts where Stripe has neither the details nor charges on,
//   made in the last REMIND_WITHIN_DAYS days. Not eval companies, not
//   paused companies (active = 0; none under pricing v3: plan.ts), not agent-trial accounts.
// - To whoever must finish it: the client when the account is being set up
//   in their name (setupPayments for: onboarding_for_email, on the account
//   made for them, stripe-client-setup.ts), else the founder (the company's
//   owner). An account made for a client whose setup was dropped has
//   nobody to send to: skipped.
// - When: the first REMIND_AFTER_MS[0] (48 h) after it started (the
//   account was made; for a client, the latest link we emailed them), the
//   second REMIND_AFTER_MS[1] (7 days) after, at least SECOND_GAP_MS after
//   the first. At most REMINDERS_MAX per account, recorded in
//   stripe_onboarding_reminder (migration 0092, with the start the first
//   one counted from, so the second counts from the same): claimed before
//   sending (two runs at once send one), given back when nothing goes out.
// - Stripe is read live first (the row can be behind): submitted details or
//   charges on stop it for good; an account Stripe rejected or can't find
//   is skipped. The fresh status is saved.
// - The link must work when it is clicked, so never Stripe's own (single
//   use, minutes): the founder gets /api/company/<id>/stripe/onboard (sign
//   in, then a fresh Stripe link: worker.ts); the client a new
//   /payments-setup/<token> (30 days, a fresh Stripe link on each click),
//   the ones before to that address revoked once the email went out (a
//   failed send leaves both working: Resend may have taken it anyway).
// - In the company's brand (company.brand), from its noreply@ (Firmkit
//   <noreply@firmkit.cc>: brand.ts brandMail, via sendPlatformEmail),
//   plain short text, what Stripe
//   still needs in one line of plain words (requirements.currently_due),
//   one stop link (signed, per account; also List-Unsubscribe one-click).
// - Within the platform's daily cap (caps.ts payment_onboarding_email).
// - The admin's dry run (admin.ts POST /admin/api/stripe/onboarding-reminders):
//   who would get one now, nothing claimed, minted or sent (Stripe's fresh
//   status is saved, as any refresh does); with preview, a
//   sample of both texts to the admin's own address only.
import type { Env } from "../../platform/types";
import { escapeHtml } from "../../platform/types";
import { b64url, sha256Hex, timingSafeEqual } from "../../platform/encode";
import { brandMail, brandOf, brandOfHost, type Brand } from "../../platform/brand";
import { reserveDailyCap } from "../../platform/caps";
import { sendPlatformEmail } from "../email/mail";
import { platformCall, saveAccountStatus, StripeApiError } from "./stripe-connect";
import { PAYMENTS_SETUP_PATH, SETUP_LINK_DAYS } from "./stripe-client-setup";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** After the start: the first reminder, then the second. */
export const REMIND_AFTER_MS = [48 * HOUR, 7 * DAY] as const;
export const REMINDERS_MAX = REMIND_AFTER_MS.length;
/** The second at least this long after the first (the cron isn't to the second). */
export const SECOND_GAP_MS = 5 * DAY - 3 * HOUR;
/** Only accounts made this recently. */
export const REMIND_WITHIN_DAYS = 30;
/** Accounts one run looks at. */
const BATCH = 50;
/** Pause after each send (Resend takes a few requests a second). */
const SEND_PAUSE_MS = 600;
/** The stop link: /payments-reminder/stop/<account id>.<signature> */
export const REMINDER_STOP_PATH = "/payments-reminder/stop/";

const iso = (ms: number) => new Date(ms).toISOString();
const firstName = (name: string | null | undefined) => (name || "").trim().split(/\s+/)[0] || "there";

// ---------- What Stripe still needs, in plain words ----------

/** Labels in the order they are said. */
const LABELS = [
  "your name",
  "date of birth",
  "address",
  "email",
  "phone number",
  "ID number",
  "a photo of your ID",
  "a proof of address",
  "your role in the business",
  "the type of business",
  "the tax or company registration number",
  "the company's details",
  "the owners and directors",
  "what the business sells",
  "a support phone number",
  "a bank account for payouts",
  "your OK on Stripe's terms",
  "a few other details"
] as const;
type Label = (typeof LABELS)[number];

/** One of Stripe's requirement fields (requirements.currently_due) as a label. */
export function labelOf(field: string): Label {
  const f = field.toLowerCase();
  if (f.startsWith("tos_acceptance")) return "your OK on Stripe's terms";
  if (f === "external_account" || f.startsWith("external_account")) return "a bank account for payouts";
  if (f === "business_type") return "the type of business";
  if (f === "business_profile.support_phone") return "a support phone number";
  if (f.startsWith("business_profile.") || f.startsWith("settings.")) return "what the business sells";
  if (/^(owners|directors|executives)/.test(f) || /\.(owner|director|executive)$/.test(f)) return "the owners and directors";
  if (/^company\.(tax_id|vat_id|registration_number)/.test(f)) return "the tax or company registration number";
  if (f.startsWith("company.")) return "the company's details";
  // A person: individual.*, representative.*, person_<id>.*
  if (/^(individual|representative|person_[a-z0-9]+)\./.test(f)) {
    const rest = f.slice(f.indexOf(".") + 1);
    if (/^(first_name|last_name|full_name_aliases)/.test(rest)) return "your name";
    if (rest.startsWith("dob")) return "date of birth";
    if (rest.startsWith("address")) return "address";
    if (rest.startsWith("email")) return "email";
    if (rest.startsWith("phone")) return "phone number";
    if (/^(id_number|ssn_last_4)/.test(rest)) return "ID number";
    if (rest.startsWith("verification.additional_document")) return "a proof of address";
    if (rest.startsWith("verification")) return "a photo of your ID";
    if (rest.startsWith("relationship")) return "your role in the business";
  }
  return "a few other details";
}

/** "a, b and c" */
function list(items: string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** What Stripe still needs, one line in plain words (never a field name),
 *  or null when Stripe lists nothing. */
export function dueInWords(due: string[]): string | null {
  const have = new Set(due.filter((f) => typeof f === "string" && f).map(labelOf));
  if (!have.size) return null;
  const items: string[] = LABELS.filter((l) => have.has(l));
  return `Stripe still needs: ${list(items)}.`;
}

const dueOf = (a: any): string[] => (Array.isArray(a?.requirements?.currently_due) ? a.requirements.currently_due.filter((x: unknown) => typeof x === "string") : []);

// ---------- The stop link ----------

async function stopSignature(secret: string, accountId: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("stripe-onboarding-stop:" + accountId))));
}

/** The stop link of one account's reminders, on the brand's site. */
export async function reminderStopUrl(secret: string, accountId: string, brand: Brand): Promise<string> {
  return `https://${brand.siteDomain}${REMINDER_STOP_PATH}${encodeURIComponent(accountId)}.${await stopSignature(secret, accountId)}`;
}

/** GET (the email's link) or POST (a mail client's one-click unsubscribe):
 *  no more reminders for that account. The link is the key. */
export async function handleOnboardingReminderStop(request: Request, env: Pick<Env, "DB" | "BETTER_AUTH_SECRET">, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  const brand = brandOfHost(url.hostname);
  const page = (status: number, title: string, line: string) =>
    new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(brand.name)}</title></head>` +
        `<body style="font-family:system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 16px;color:#222"><h1 style="font-size:22px">${escapeHtml(title)}</h1><p style="color:#555">${escapeHtml(line)}</p></body></html>`,
      { status, headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } }
    );
  const token = url.pathname.slice(REMINDER_STOP_PATH.length);
  const dot = token.lastIndexOf(".");
  let accountId = "";
  try {
    accountId = dot > 0 ? decodeURIComponent(token.slice(0, dot)) : "";
  } catch {}
  if (!/^acct_[A-Za-z0-9]{1,64}$/.test(accountId) || !env.BETTER_AUTH_SECRET || !timingSafeEqual(token.slice(dot + 1), await stopSignature(env.BETTER_AUTH_SECRET, accountId))) {
    return page(404, "Link not valid", "This stop link isn't valid. Copy the whole link from the email.");
  }
  await env.DB.prepare(
    `INSERT INTO stripe_onboarding_reminder (account_id, sent, stopped_at) VALUES (?1, 0, ?2)
     ON CONFLICT(account_id) DO UPDATE SET stopped_at = COALESCE(stopped_at, ?2)`
  )
    .bind(accountId, new Date().toISOString())
    .run();
  return page(200, "Stopped", "You won't get reminders about setting up these payments again.");
}

// ---------- The email ----------

export interface ReminderEmail {
  subject: string;
  text: string;
  html: string;
}

/** The reminder, in the company's brand. client: set up in a client's
 *  name (the email goes to them; inviter: who asked them). */
export function reminderEmail(o: {
  brand: Brand;
  firstName: string;
  companyName: string;
  startedAt: string;
  client: { inviter: string } | null;
  dueLine: string | null;
  link: string;
  n: number;
  stopUrl: string;
}): ReminderEmail {
  const on = new Date(o.startedAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
  const c = o.companyName;
  const opening = o.client
    ? `${o.client.inviter} asked you on ${on} to set up payments for ${c} with Stripe, in your name. It isn't finished yet, so ${c} can't take payments.`
    : `You started setting up payments for ${c} with Stripe on ${on}, but it isn't finished yet, so ${c} can't take payments.`;
  const linkLabel = o.client ? "Continue with Stripe" : "Finish setting up payments";
  const linkLine = o.client
    ? `About 5 minutes, on Stripe's own pages. The link works ${SETUP_LINK_DAYS} days; ${o.client.inviter} doesn't see your details.`
    : "About 5 minutes, on Stripe's own pages.";
  const until = `Reminder ${o.n} of ${REMINDERS_MAX}.`;
  const paras = [opening, ...(o.dueLine ? [o.dueLine] : [])];

  const text = [`Hi ${o.firstName},`, "", ...paras.flatMap((p) => [p, ""]), `${linkLabel}: ${o.link}`, linkLine, "", `${until} Stop these reminders: ${o.stopUrl}`, "", o.brand.name].join("\n");

  const e = escapeHtml;
  const p = (s: string) => `<p style="margin:0 0 14px">${s}</p>`;
  const html =
    `<div style="font-family:system-ui,-apple-system,sans-serif;font-size:15px;line-height:1.5;color:#222;max-width:520px">` +
    p(`Hi ${e(o.firstName)},`) +
    paras.map((s) => p(e(s))).join("") +
    p(`<a href="${e(o.link)}">${e(linkLabel)}</a><br><span style="color:#666;font-size:13px">${e(linkLine)}</span>`) +
    `<p style="margin:0 0 14px;color:#666;font-size:13px">${e(until)} <a href="${e(o.stopUrl)}" style="color:#666">Stop these reminders</a></p>` +
    p(e(o.brand.name)) +
    `</div>`;
  return { subject: `Finish setting up payments for ${c}`, text, html };
}

// ---------- The daily run ----------

interface Candidate {
  company_id: string;
  account_id: string;
  created_at: string;
  created_for_email: string | null;
  onboarding_for_email: string | null;
  onboarding_for_name: string | null;
  onboarding_invited_by: string | null;
  link_at: string | null;
  company_name: string;
  brand: string | null;
  owner_email: string | null;
  owner_name: string | null;
  inviter_email: string | null;
  inviter_name: string | null;
  sent: number | null;
  last_sent_at: string | null;
  started_at: string | null;
}

export interface WouldSend {
  companyId: string;
  accountId: string;
  /** founder | client */
  to: "founder" | "client";
  email: string;
  n: number;
  dueLine: string | null;
  /** The sender: the company brand's noreply@ (brand.ts brandMail) */
  from: string;
}

export interface ReminderRun {
  sent: number;
  /** Who got one (or, in a dry run, would get one) */
  recipients: WouldSend[];
  /** Why the others didn't, counted */
  skipped: Record<string, number>;
}

/** Which reminder is due now (1 or 2), or 0. */
export function reminderDue(o: { startedAt: number; sent: number; lastSentAt: number | null }, now: number): number {
  const age = now - o.startedAt;
  if (o.sent >= REMINDERS_MAX) return 0;
  if (age < REMIND_AFTER_MS[o.sent]) return 0;
  if (o.sent > 0 && o.lastSentAt !== null && now - o.lastSentAt < SECOND_GAP_MS) return 0;
  return o.sent + 1;
}

/** The daily run (dryRun: who would get one; nothing claimed, minted or sent). */
export async function sendOnboardingReminders(
  env: Pick<Env, "DB" | "RESEND_API_KEY" | "BETTER_AUTH_SECRET" | "STRIPE_CONNECT_LIVE_KEY" | "STRIPE_TEST_SECRET_KEY">,
  now = Date.now(),
  o: { dryRun?: boolean; pauseMs?: number } = {}
): Promise<ReminderRun> {
  const out: ReminderRun = { sent: 0, recipients: [], skipped: {} };
  const skip = (why: string) => (out.skipped[why] = (out.skipped[why] || 0) + 1);
  if (!env.STRIPE_CONNECT_LIVE_KEY || !env.BETTER_AUTH_SECRET || (!o.dryRun && !env.RESEND_API_KEY)) return out;
  const rows =
    ((
      await env.DB.prepare(
        `SELECT a.company_id, a.account_id, a.created_at, a.created_for_email, a.onboarding_for_email, a.onboarding_for_name, a.onboarding_invited_by,
                (SELECT MAX(l.created_at) FROM stripe_setup_link l WHERE l.company_id = a.company_id AND lower(l.email) = lower(a.onboarding_for_email)) AS link_at,
                c.name AS company_name, c.brand, u.email AS owner_email, u.name AS owner_name, iu.email AS inviter_email, iu.name AS inviter_name,
                r.sent, r.last_sent_at, r.started_at
         FROM stripe_account a
         JOIN "company" c ON c.id = a.company_id
         JOIN "user" u ON u.id = c.user_id
         LEFT JOIN "user" iu ON iu.id = a.onboarding_invited_by
         LEFT JOIN stripe_onboarding_reminder r ON r.account_id = a.account_id
         WHERE a.mode = 'live' AND a.charges_enabled = 0 AND a.details_submitted = 0
           AND a.created_at <= ?1 AND a.created_at >= ?2
           AND NOT EXISTS (SELECT 1 FROM eval_company e WHERE e.id = c.id)
           AND COALESCE(r.sent, 0) < ?3 AND r.stopped_at IS NULL
           -- Nothing to do for a while: the second not yet due
           AND (COALESCE(r.sent, 0) = 0 OR (r.last_sent_at <= ?5 AND COALESCE(r.started_at, a.created_at) <= ?6))
           -- Never: rejected at Stripe, made for a client whose setup was dropped, an agent trial's founder
           AND COALESCE(a.disabled_reason, '') NOT LIKE 'rejected%'
           AND (a.created_for_email IS NULL OR lower(a.created_for_email) = lower(a.onboarding_for_email))
           AND (a.created_for_email IS NOT NULL OR u.email NOT LIKE '%@trial.invalid')
         ORDER BY a.created_at
         LIMIT ?4`
      )
        .bind(iso(now - REMIND_AFTER_MS[0]), iso(now - REMIND_WITHIN_DAYS * DAY), REMINDERS_MAX, BATCH, iso(now - SECOND_GAP_MS), iso(now - REMIND_AFTER_MS[1]))
        .all<Candidate>()
    ).results ?? []) as Candidate[];

  for (const r of rows) {
    try {
      const why = await remindOne(env, r, now, o, out);
      if (why) skip(why);
      else if (!o.dryRun) await new Promise((res) => setTimeout(res, o.pauseMs ?? SEND_PAUSE_MS));
    } catch (e) {
      skip("error");
      console.log("stripe onboarding reminder failed", String((e as Error)?.message || e).slice(0, 160));
    }
  }
  return out;
}

const lower = (s: string | null | undefined) => (s ? s.toLowerCase() : null);

/** One account: null when a reminder went out (or would), else why not. */
async function remindOne(
  env: Pick<Env, "DB" | "RESEND_API_KEY" | "BETTER_AUTH_SECRET" | "STRIPE_CONNECT_LIVE_KEY" | "STRIPE_TEST_SECRET_KEY">,
  r: Candidate,
  now: number,
  o: { dryRun?: boolean },
  out: ReminderRun
): Promise<string | null> {
  // Whoever must finish it
  const clientEmail = lower(r.onboarding_for_email);
  const client = !!clientEmail && lower(r.created_for_email) === clientEmail;
  if (!client && r.created_for_email) return "no_recipient"; // made for a client, setup dropped
  const to = client ? clientEmail! : (r.owner_email || "").trim();
  if (!to || (!client && /@trial\.invalid$/i.test(to))) return "no_recipient";

  // The start: the first reminder's (links it sent don't move it), else
  // the account made or, for a client, the latest link the owner sent
  const startedAt = (r.started_at && Date.parse(r.started_at)) || Math.max(Date.parse(r.created_at) || 0, client ? Date.parse(r.link_at || "") || 0 : 0);
  const sent = Number(r.sent) || 0;
  const n = reminderDue({ startedAt, sent, lastSentAt: r.last_sent_at ? Date.parse(r.last_sent_at) : null }, now);
  if (!n) return "not_due";

  // What Stripe says now (the row can be behind)
  let acct: any;
  try {
    acct = await platformCall(env as Env, "live", "GET", `/v1/accounts/${r.account_id}`);
  } catch (e) {
    return e instanceof StripeApiError && (e.status === 404 || e.status === 403) ? "gone_at_stripe" : "stripe_unavailable";
  }
  await saveAccountStatus(env.DB, r.account_id, acct);
  if (acct?.details_submitted || acct?.charges_enabled) return "finished";
  if (/^rejected/.test(String(acct?.requirements?.disabled_reason || ""))) return "rejected";
  const dueLine = dueInWords(dueOf(acct));
  const brand = brandOf(r.brand);

  const recipient: WouldSend = { companyId: r.company_id, accountId: r.account_id, to: client ? "client" : "founder", email: to, n, dueLine, from: `${brand.name} <${brandMail(brand).platformFrom}>` };
  if (o.dryRun) {
    out.recipients.push(recipient);
    return null;
  }

  // Claim it (one statement: two runs at once send one); given back when nothing goes out
  const at = iso(now);
  const claimed = await env.DB.prepare(
    `INSERT INTO stripe_onboarding_reminder (account_id, company_id, sent, last_sent_at, started_at) VALUES (?1, ?2, 1, ?3, ?6)
     ON CONFLICT(account_id) DO UPDATE SET sent = sent + 1, last_sent_at = ?3, started_at = COALESCE(started_at, ?6)
       WHERE stripe_onboarding_reminder.sent = ?4 AND stripe_onboarding_reminder.stopped_at IS NULL AND stripe_onboarding_reminder.sent < ?5
     RETURNING sent AS n`
  )
    .bind(r.account_id, r.company_id, at, sent, REMINDERS_MAX, iso(startedAt))
    .first<{ n: number }>();
  if (!claimed) return "claimed_elsewhere";
  let ok = false;
  let tokenHash: string | null = null;
  try {
    if (!(await reserveDailyCap(env.DB, "payment_onboarding_email"))) return "cap";
    const site = `https://${brand.siteDomain}`;
    let link: string;
    if (client) {
      // A new client link (30 days, a fresh Stripe link on each click); the
      // one before is revoked once this email went out
      const token = "opps_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
      tokenHash = await sha256Hex("payments-setup:" + token);
      await env.DB.prepare(`INSERT INTO stripe_setup_link (token_hash, company_id, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`)
        .bind(tokenHash, r.company_id, to, at, now + SETUP_LINK_DAYS * DAY)
        .run();
      link = site + PAYMENTS_SETUP_PATH + token;
    } else {
      // Signed in as the owner, a fresh Stripe link (worker.ts)
      link = `${site}/api/company/${encodeURIComponent(r.company_id)}/stripe/onboard`;
    }
    const stop = await reminderStopUrl(env.BETTER_AUTH_SECRET, r.account_id, brand);
    const inviter = r.inviter_name?.trim() || r.inviter_email || r.owner_name?.trim() || r.owner_email || "The business's owner";
    const mail = reminderEmail({
      brand,
      firstName: firstName(client ? r.onboarding_for_name : r.owner_name),
      companyName: r.company_name,
      startedAt: iso(startedAt),
      client: client ? { inviter } : null,
      dueLine,
      link,
      n: Number(claimed.n) || n,
      stopUrl: stop
    });
    ok = await sendPlatformEmail(
      env.RESEND_API_KEY,
      // Already in the brand: sent as is (the company's name is never rewritten)
      { to, subject: mail.subject, text: mail.text, html: mail.html, brand, textIsData: true, headers: { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } },
      // A retry on another day is another email (its new link)
      `stripe-onboarding-reminder-${r.account_id}-${Number(claimed.n) || n}-${at.slice(0, 10)}`
    );
    if (!ok) return "send_failed";
    if (tokenHash) {
      // Only that client's older links: never one the owner sent someone meanwhile
      await env.DB.prepare(`UPDATE stripe_setup_link SET revoked_at = ? WHERE company_id = ? AND email = ? AND created_at < ? AND revoked_at IS NULL AND token_hash != ?`)
        .bind(now, r.company_id, to, at, tokenHash)
        .run();
    }
    out.sent++;
    out.recipients.push(recipient);
    return null;
  } finally {
    if (!ok) {
      await env.DB.prepare(`UPDATE stripe_onboarding_reminder SET sent = sent - 1, last_sent_at = ?1 WHERE account_id = ?2 AND last_sent_at = ?3`)
        .bind(r.last_sent_at, r.account_id, at)
        .run()
        .catch(() => {});
      // The new link stays: Resend may have delivered it all the same
    }
  }
}

/** A sample of both texts (the admin's preview), with made-up values. */
export async function sampleReminders(secret: string, brand: Brand): Promise<ReminderEmail[]> {
  const stopUrl = await reminderStopUrl(secret, "acct_SAMPLE0000000000", brand);
  const base = {
    brand,
    firstName: "Sam",
    companyName: "Sample Bakery",
    startedAt: "2026-12-01T13:23:05.299Z",
    dueLine: dueInWords(["business_profile.mcc", "external_account", "representative.first_name", "representative.dob.day", "representative.address.city", "representative.phone", "tos_acceptance.date"]),
    n: 1,
    stopUrl
  };
  return [
    reminderEmail({ ...base, client: null, link: `https://${brand.siteDomain}/api/company/sample/stripe/onboard` }),
    reminderEmail({ ...base, client: { inviter: "Alex Maker" }, link: `https://${brand.siteDomain}${PAYMENTS_SETUP_PATH}opps_sample` })
  ];
}
