// One email when a live Stripe write still waits for the founder a day
// after their AI asked for it (Jan, 25 Dec 2026). The card is made when the
// AI asks (stripe-tools.ts holdLiveRequest; an app's live rule:
// appRuleCard), and its confirm link puts it in the founder's inbox
// (confirmations.ts indexCard: kind 'card', CONFIRM_TTL_MS, /approvals/<id>).
// When the AI ran on a schedule, or the founder never saw the link in the
// chat, nothing else tells them: so the daily cron (07:00 UTC, next to the
// onboarding reminder, stripe-onboarding-reminder.ts):
//
// - Who: confirmations of kind 'card', still pending, asked at least
//   REMIND_AFTER_MS (24 h) ago and waiting at least LEFT_MS more, of an
//   owner who still owns the company (a handover since: not theirs any
//   more). Not eval companies or eval users, not agent-trial accounts
//   (@trial.invalid), not after the founder's stop link (weekly_review_stop,
//   reminder-stop.ts: every reminder of ours). Paused companies: there are
//   none under pricing v3 (plan.ts), as for the onboarding reminder.
// - Which cards: the confirmation row doesn't say (indexCard stores only the
//   card's id), so the cards are read from the company's object, one call
//   per company (as /approvals does: approvals.ts), never one per row. Only
//   REMIND_ACTIONS: a live Stripe write (money in or out: a payment link, a
//   price, a refund, a coupon ...) and an app's live Stripe rule. Never ads
//   (ads-approval.ts emails those), posts or the posting rule, the founder's
//   own account (stripe_owner_account: no money moves) or the old
//   stripe_shared_link (it can't run any more). A card no longer waiting
//   there: its row is closed, as the inbox does. A row whose asking
//   connection is gone: skipped (its page can't confirm it any more).
// - Once per confirmation: confirmation_reminder (migration 0207), keyed by
//   the row and the moment it was asked (indexCard renews created_at only
//   when it was asked anew: then it counts as a new one). Claimed before
//   sending (two runs at once send one), given back when nothing went out.
// - To the owner who asked (the row's user), at their account's address, in
//   the company's brand (brandOf, from its noreply@: brandMail, via
//   sendPlatformEmail), plain and short: what waits (from the card: e.g. "a
//   live payment link for €12.00 for "Bread box""), for which company, when
//   it was asked, that it needs their OK (and their passkey, unless it only
//   puts something on sale: stripe-sell.ts), until when it waits, and one
//   link: its page, /approvals/<id> (they sign in there). Never a token or a
//   one-use link. One stop line (the founder's stop link) and
//   List-Unsubscribe one-click.
// - Within the platform's daily cap (caps.ts confirm_reminder_email).
// - The admin's dry run (admin.ts POST /admin/api/approvals/reminders): who
//   would get one now, nothing claimed, closed or sent; with preview, a
//   sample of the texts to the admin's own address only.
import type { Env } from "../../platform/types";
import { escapeHtml } from "../../platform/types";
import { brandMail, brandOf, type Brand } from "../../platform/brand";
import { reserveDailyCap } from "../../platform/caps";
import { emailButton, emailLayout, MUTED_STYLE, type LaidOutHtml } from "../../platform/email-layout";
import { closeCardConfirmation, confirmUrl } from "../../platform/confirmations";
import { companyDo } from "../../platform/company-region";
import { usableGrant } from "../../platform/claude-org";
import { notEvalUser } from "../../platform/evals";
import { stopUrl } from "../../platform/reminder-stop";
import type { Card } from "../../platform/cards";
import { sendPlatformEmail } from "../email/mail";
import { STRIPE_APP_RULE_ACTION, STRIPE_LIVE_REQUEST_ACTION, amountShown, heldParams, oneLine, refundedId } from "./stripe-tools";
import { sellsOnly } from "./stripe-sell";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** Asked this long ago and still waiting: the email */
export const REMIND_AFTER_MS = DAY;
/** ... unless it waits less than this more (the email would come too late) */
export const LEFT_MS = 2 * HOUR;
/** The cards it is about: money in or out on the founder's live Stripe */
export const REMIND_ACTIONS: readonly string[] = [STRIPE_LIVE_REQUEST_ACTION, STRIPE_APP_RULE_ACTION];
/** Confirmations one run looks at */
const BATCH = 100;
/** Pause after each send (Resend takes a few requests a second) */
const SEND_PAUSE_MS = 600;
/** Reminder rows are kept this long (the confirmations themselves go a month after they expire) */
const KEEP_MS = 60 * DAY;

const firstName = (name: string | null | undefined) => (name || "").trim().split(/\s+/)[0] || "there";
const short = (s: string, n: number) => {
  const t = oneLine(s.trim().replace(/\s+/g, " "));
  return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t;
};
const dayOf = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
const timeOf = (ms: number) => `${dayOf(ms)}, ${new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC`;

// ---------- What waits, in plain words ----------

export interface WhatWaits {
  /** For the subject: "A live payment link" */
  short: string;
  /** For the text: "a live payment link for €12.00 for "Bread box"" */
  what: string;
  /** Confirming takes their passkey (not when it only puts something on sale) */
  passkey: boolean;
}

/** What a POST to a path of Stripe's makes, or null */
const NOUNS: [RegExp, string][] = [
  [/^\/v1\/payment_links$/, "a live payment link"],
  [/^\/v1\/payment_links\/[^/]+$/, "a change to a live payment link"],
  [/^\/v1\/prices$/, "a new live price"],
  [/^\/v1\/prices\/[^/]+$/, "a change to a live price"],
  [/^\/v1\/products$/, "a new live product"],
  [/^\/v1\/products\/[^/]+$/, "a change to a live product"],
  [/^\/v1\/refunds$/, "a refund"],
  [/^\/v1\/coupons$/, "a coupon"],
  [/^\/v1\/promotion_codes$/, "a promotion code"],
  [/^\/v1\/invoices$/, "an invoice"],
  [/^\/v1\/subscriptions$/, "a subscription"],
  [/^\/v1\/checkout\/sessions$/, "a checkout page"]
];

/** The card in plain words, or null when it isn't one of REMIND_ACTIONS.
 *  Amounts only from the request's own parameters, with their currency
 *  (amountShown: never a guess); the name of what is sold as the request
 *  has it, cut short. */
export function whatWaits(card: Pick<Card, "payload">): WhatWaits | null {
  const p = (card.payload || {}) as Record<string, any>;
  const action = String(p._action || "");
  if (action === STRIPE_APP_RULE_ACTION) {
    const app = short(String(p._app || "your app"), 40);
    const allows = short(String(p.allows || "send a kind of live request"), 80);
    return { short: "A live Stripe rule", what: `a rule that lets your app ${app} ${allows} on your live Stripe account`, passkey: true };
  }
  if (action !== STRIPE_LIVE_REQUEST_ACTION) return null;
  const held = (p._req || {}) as { method?: string; path?: string; query?: string; body?: string };
  const method = String(held.method || "POST");
  const path = String(held.path || "");
  const params = heldParams({ query: String(held.query || ""), body: String(held.body || "") });
  const noun = method === "POST" ? NOUNS.find(([re]) => re.test(path))?.[1] : method === "DELETE" ? "a delete on your live Stripe account" : null;
  // Amounts, with the currency the confirm page shows them in (approvalView)
  const currency = (typeof p._currency === "string" && p._currency) || (refundedId(path, params) ? "" : params.get("currency")) || "";
  const amounts = [...new Set([...params].flatMap(([k, v]) => {
    const a = amountShown(params, k, v, currency);
    return a?.known ? [oneLine(a.text)] : [];
  }))];
  const amount = amounts.length ? ` for ${amounts.slice(0, 2).join(" and ")}${amounts.length > 2 ? " and more" : ""}` : "";
  // What is sold, by its name in the request
  const name = [...params].find(([k]) => /product_data\]?\[name\]$/.test(k) || (k === "name" && path === "/v1/products"))?.[1];
  const named = name && name.trim() ? ` for "${short(name, 60)}"` : "";
  // A refund without an amount: all that is left of the payment
  const full = path === "/v1/refunds" && !params.has("amount") ? "a full refund" : null;
  const what = noun ? `${full || noun}${amount}${named}` : `a live Stripe request (${short(`${method} ${path}`, 80)})${amount}`;
  const shortWord = noun ? noun.replace(/^an? /, "") : "live Stripe request";
  return { short: shortWord.charAt(0).toUpperCase() + shortWord.slice(1), what, passkey: !sellsOnly(held as any) };
}

// ---------- The email ----------

export interface ConfirmReminderEmail {
  subject: string;
  text: string;
  html: LaidOutHtml;
}

export function confirmReminderEmail(o: { brand: Brand; firstName: string; companyName: string; waits: WhatWaits; askedAt: number; expiresAt: number; link: string; stopUrl: string }): ConfirmReminderEmail {
  const c = o.companyName;
  const paras = [
    `On ${dayOf(o.askedAt)} your AI asked for ${o.waits.what}, for ${c}. It hasn't happened: it waits for your OK.`,
    o.waits.passkey ? "Confirming takes your passkey; the page asks for it." : "It needs only your OK, signed in.",
    `It waits until ${timeOf(o.expiresAt)}. After that your AI has to ask again.`
  ];
  const label = "Check and confirm";
  const linkLine = "Sign in there: the page shows exactly what it does. You can also decline it.";
  const stopLine = "One email per request.";
  const text = [`Hi ${o.firstName},`, "", ...paras.flatMap((p) => [p, ""]), `${label}: ${o.link}`, linkLine, "", `${stopLine} Stop these reminders: ${o.stopUrl}`, "", o.brand.name].join("\n");
  const e = escapeHtml;
  const p = (s: string) => `<p>${s}</p>`;
  const html = emailLayout({
    brand: o.brand,
    bodyHtml:
      p(`Hi ${e(o.firstName)},`) +
      paras.map((s) => p(e(s))).join("") +
      emailButton(o.brand, label, o.link) +
      `<p class="el-muted" style="${MUTED_STYLE}">${e(linkLine)}</p>` +
      `<p class="el-muted" style="${MUTED_STYLE}">${e(stopLine)} <a href="${e(o.stopUrl)}" class="el-muted" style="${MUTED_STYLE}">Stop these reminders</a></p>` +
      p(e(o.brand.name))
  });
  return { subject: `${o.waits.short} for ${c} waits for your OK`, text, html };
}

// ---------- The daily run ----------

interface Candidate {
  id: string;
  user_id: string;
  company_id: string;
  card_id: string;
  grant_id: string | null;
  created_at: number;
  expires_at: number;
  company_name: string;
  company_slug: string | null;
  brand: string | null;
  email: string;
  user_name: string | null;
}

export interface WouldSend {
  confirmationId: string;
  companyId: string;
  email: string;
  what: string;
  /** The sender: the company brand's noreply@ (brand.ts brandMail) */
  from: string;
}

export interface ConfirmReminderRun {
  sent: number;
  /** Who got one (or, in a dry run, would get one) */
  recipients: WouldSend[];
  /** Why the others didn't, counted */
  skipped: Record<string, number>;
}

type RunEnv = Pick<Env, "DB" | "RESEND_API_KEY" | "BETTER_AUTH_SECRET" | "COMPANY_DO" | "EMA_FROM" | "EMA_COMPANIES">;

/** The company's cards, read once per company (null: its object couldn't be read) */
type CardsOf = (company: { id: string; slug: string; name: string }) => Promise<Card[] | null>;

/** The daily run (dryRun: who would get one; nothing claimed, closed or sent). */
export async function sendConfirmReminders(env: RunEnv, now = Date.now(), o: { dryRun?: boolean; pauseMs?: number } = {}): Promise<ConfirmReminderRun> {
  const out: ConfirmReminderRun = { sent: 0, recipients: [], skipped: {} };
  const skip = (why: string) => (out.skipped[why] = (out.skipped[why] || 0) + 1);
  if (!env.BETTER_AUTH_SECRET || (!o.dryRun && !env.RESEND_API_KEY)) return out;
  if (!o.dryRun) await env.DB.prepare(`DELETE FROM confirmation_reminder WHERE sent_at < ?`).bind(now - KEEP_MS).run().catch(() => {});
  const rows =
    ((
      await env.DB.prepare(
        `SELECT f.id, f.user_id, f.company_id, f.card_id, f.grant_id, f.created_at, f.expires_at,
                c.name AS company_name, c.slug AS company_slug, c.brand, u.email, u.name AS user_name
         FROM confirmation f
         JOIN "company" c ON c.id = f.company_id AND c.user_id = f.user_id
         JOIN "user" u ON u.id = f.user_id
         WHERE f.kind = 'card' AND f.card_id IS NOT NULL AND f.status = 'pending'
           AND f.created_at <= ?1 AND f.expires_at > ?2
           AND NOT EXISTS (SELECT 1 FROM confirmation_reminder r WHERE r.confirmation_id = f.id AND r.asked_at = f.created_at)
           AND NOT EXISTS (SELECT 1 FROM weekly_review_stop s WHERE s.user_id = f.user_id)
           AND NOT EXISTS (SELECT 1 FROM eval_company e WHERE e.id = c.id)
           AND ${notEvalUser("f.user_id")}
           AND u.email IS NOT NULL AND u.email NOT LIKE '%@trial.invalid'
         ORDER BY f.created_at
         LIMIT ?3`
      )
        .bind(now - REMIND_AFTER_MS, now + LEFT_MS, BATCH)
        .all<Candidate>()
    ).results ?? []) as Candidate[];

  // One read of the company's object per company, whatever its number of rows
  const byCompany = new Map<string, Promise<Card[] | null>>();
  const cardsOf: CardsOf = (company) => {
    if (!byCompany.has(company.id)) {
      const stub = companyDo(env as Env, company.id) as unknown as { mcpAppData(c: { id: string; slug: string; name: string }, what: "cards"): Promise<{ cards: Card[] }> };
      byCompany.set(
        company.id,
        stub.mcpAppData(company, "cards").then(
          (x) => x.cards,
          (e) => (console.log("confirm reminder: cards not read", String((e as Error)?.message || e).slice(0, 120)), null)
        )
      );
    }
    return byCompany.get(company.id)!;
  };

  for (const r of rows) {
    try {
      const why = await remindOne(env, r, now, o, out, cardsOf);
      if (why) skip(why);
      else if (!o.dryRun) await new Promise((res) => setTimeout(res, o.pauseMs ?? SEND_PAUSE_MS));
    } catch (e) {
      skip("error");
      console.log("confirm reminder failed", String((e as Error)?.message || e).slice(0, 160));
    }
  }
  return out;
}

/** One confirmation: null when a reminder went out (or would), else why not. */
async function remindOne(env: RunEnv, r: Candidate, now: number, o: { dryRun?: boolean }, out: ConfirmReminderRun, cardsOf: CardsOf): Promise<string | null> {
  const to = (r.email || "").trim();
  if (!to) return "no_recipient";
  const cards = await cardsOf({ id: r.company_id, slug: r.company_slug || "", name: r.company_name });
  if (!cards) return "cards_unavailable";
  const card = cards.find((c) => c.id === r.card_id);
  if (!card || card.status !== "pending") {
    // Decided meanwhile (in the chat, by its link): its inbox entry closes, as /approvals does
    if (!o.dryRun) await closeCardConfirmation(env.DB, r.company_id, r.card_id, "done");
    return "not_waiting";
  }
  const waits = whatWaits(card);
  if (!waits) return "not_money";
  // Its page confirms only while the connection that asked is still there
  const grant = r.grant_id ? await usableGrant(env, r.grant_id).catch(() => null) : null;
  if (!grant || grant.user_id !== r.user_id) return "connection_gone";

  const brand = brandOf(r.brand);
  const recipient: WouldSend = { confirmationId: r.id, companyId: r.company_id, email: to, what: waits.what, from: `${brand.name} <${brandMail(brand).platformFrom}>` };
  if (o.dryRun) {
    out.recipients.push(recipient);
    return null;
  }

  // Claim it (one statement: two runs at once send one); given back when nothing goes out
  const claimed = await env.DB.prepare(
    `INSERT INTO confirmation_reminder (confirmation_id, asked_at, user_id, company_id, sent_at) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT (confirmation_id, asked_at) DO NOTHING RETURNING confirmation_id`
  )
    .bind(r.id, r.created_at, r.user_id, r.company_id, now)
    .first();
  if (!claimed) return "claimed_elsewhere";
  let ok = false;
  try {
    if (!(await reserveDailyCap(env.DB, "confirm_reminder_email"))) return "cap";
    const stop = await stopUrl(env.BETTER_AUTH_SECRET, r.user_id, brand);
    const mail = confirmReminderEmail({
      brand,
      firstName: firstName(r.user_name),
      companyName: r.company_name,
      waits,
      askedAt: r.created_at,
      expiresAt: r.expires_at,
      link: confirmUrl(`https://${brand.siteDomain}`, r.id),
      stopUrl: stop
    });
    ok = await sendPlatformEmail(
      env.RESEND_API_KEY,
      // Already in the brand: sent as is (the company's name is never rewritten)
      { to, subject: mail.subject, text: mail.text, html: mail.html, brand, textIsData: true, headers: { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } },
      `confirm-reminder-${r.id}-${r.created_at}`
    );
    if (!ok) return "send_failed";
    out.sent++;
    out.recipients.push(recipient);
    return null;
  } finally {
    if (!ok) {
      await env.DB.prepare(`DELETE FROM confirmation_reminder WHERE confirmation_id = ? AND asked_at = ? AND sent_at = ?`)
        .bind(r.id, r.created_at, now)
        .run()
        .catch(() => {});
    }
  }
}

/** A sample of the texts (the admin's preview), with made-up values. */
export async function sampleConfirmReminders(secret: string, brand: Brand): Promise<ConfirmReminderEmail[]> {
  const base = {
    brand,
    firstName: "Sam",
    companyName: "Sample Bakery",
    askedAt: Date.parse("2026-12-24T09:12:00Z"),
    expiresAt: Date.parse("2026-12-31T09:12:00Z"),
    link: confirmUrl(`https://${brand.siteDomain}`, "cf_SAMPLE0000000000"),
    stopUrl: await stopUrl(secret, "sample", brand)
  };
  const link = whatWaits({
    payload: {
      _action: STRIPE_LIVE_REQUEST_ACTION,
      _req: { method: "POST", path: "/v1/payment_links", query: "", body: "line_items[0][quantity]=1&line_items[0][price_data][currency]=eur&line_items[0][price_data][unit_amount]=1200&line_items[0][price_data][product_data][name]=Bread%20box" }
    }
  })!;
  const refund = whatWaits({ payload: { _action: STRIPE_LIVE_REQUEST_ACTION, _currency: "eur", _req: { method: "POST", path: "/v1/refunds", query: "", body: "payment_intent=pi_sample&amount=2500" } } })!;
  return [confirmReminderEmail({ ...base, waits: link }), confirmReminderEmail({ ...base, waits: refund })];
}
