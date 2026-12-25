// One email when a live Stripe write still waits for the founder a day
// after it was asked for (Jan, 25 Dec 2026). The card is made when the AI
// or an app asks (stripe-tools.ts holdLiveRequest; an app's live rule:
// appRuleCard), and its confirm link puts it in the founder's inbox
// (confirmations.ts indexCard: kind 'card', CONFIRM_TTL_MS, /approvals/<id>).
// When the AI ran on a schedule, or the founder never saw the link in the
// chat, nothing else tells them: so the daily cron (07:00 UTC, next to the
// onboarding reminder, stripe-onboarding-reminder.ts):
//
// - Who: confirmations of kind 'card', still pending, asked at least
//   REMIND_AFTER_MS (24 h) ago and waiting at least LEFT_MS more, of an
//   owner who still owns the company (a handover since: not theirs any
//   more), not handled yet for that ask (confirmation.reminded_for, migration
//   0207). Not eval companies or eval users, not agent-trial accounts
//   (@trial.invalid), not after the founder's stop link (weekly_review_stop,
//   reminder-stop.ts: every reminder of ours). Paused companies: there are
//   none under pricing v3 (plan.ts), as for the onboarding reminder.
// - Which cards: the confirmation row doesn't say (indexCard stores only the
//   card's id), so the cards are read from the company's object, one call
//   per company (as /approvals does: approvals.ts), never one per row, each
//   given READ_MS (a hung object doesn't stall the run), and none started
//   after RUN_MS (10 minutes; the rest waits for the next day). Only
//   REMIND_ACTIONS: a live Stripe write (money in or out: a payment link, a
//   price, a refund, a coupon ...) and an app's live Stripe rule. Never ads
//   (ads-approval.ts emails those), posts or the posting rule, the founder's
//   own account (stripe_owner_account: no money moves) or the old
//   stripe_shared_link (it can't run any more); nor a row whose asking
//   connection is gone (its page can't confirm it any more). Those are
//   marked handled for that ask, so they don't come back every day. A card
//   no longer waiting there: its row is closed, as the inbox does.
// - Once per ask: reminded_for = the created_at it was for (indexCard renews
//   created_at only when it is asked anew: then it counts as a new one).
//   Claimed with one conditional UPDATE right before sending (still pending,
//   the same ask, not expired, not handled: two runs at once send one, and
//   nothing just decided is reminded of); given back only when nothing can
//   have gone out (the cap, an error before the send). Refused or unknown
//   at the mail provider: kept (the idempotency key covers a retry anyway).
// - At most one email per founder per run: one waiting request, its own
//   page (/approvals/<id>); several, one line each and the inbox
//   (/approvals). They sign in there. Never a token or a one-use link.
// - To the owner who asked (the row's user), at their account's address, in
//   the company's brand (brandOf; for several companies of different brands,
//   the founder's own), from its noreply@ (brandMail, via sendPlatformEmail),
//   plain and short: what waits (from the card: e.g. "a live payment link
//   for €12.00 for "Bread box""), for which company, when it was asked and
//   by whom (their AI, or their app), that it needs their OK (and their
//   passkey, unless it only puts something on sale: stripe-sell.ts), until
//   when it waits. What the AI or app wrote (a product's name, what a rule
//   allows) and the company's name are cut short and any address in them
//   defanged. One stop line (the
//   founder's stop link) and List-Unsubscribe one-click.
// - Within the platform's daily cap (caps.ts confirm_reminder_email).
// - The admin's dry run (admin.ts POST /admin/api/approvals/reminders): who
//   would get one now, nothing claimed, marked, closed or sent; with
//   preview, a sample of the texts to the admin's own address only.
import type { Env } from "../../platform/types";
import { escapeHtml } from "../../platform/types";
import { brandMail, brandOf, type Brand } from "../../platform/brand";
import { reserveDailyCap } from "../../platform/caps";
import { emailButton, emailLayout, MUTED_STYLE, type LaidOutHtml } from "../../platform/email-layout";
import { closeCardConfirmation, confirmUrl, inboxUrl } from "../../platform/confirmations";
import { companyDo } from "../../platform/company-region";
import { usableGrant } from "../../platform/claude-org";
import { sha256Hex } from "../../platform/encode";
import { notEvalUser } from "../../platform/evals";
import { stopUrl } from "../../platform/reminder-stop";
import type { Card } from "../../platform/cards";
import { platformEmailOutcome } from "../email/mail";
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
/** One company's cards: read within this, else skipped this run */
export const READ_MS = 8000;
/** The whole run: no new company read is started after this (the cron has 15
 *  minutes); what is left is picked up the next day */
export const RUN_MS = 10 * 60_000;
/** Pause after each send (Resend takes a few requests a second) */
const SEND_PAUSE_MS = 600;

const firstName = (name: string | null | undefined) => (name || "").trim().split(/\s+/)[0] || "there";
/** Text the AI, an app or the founder wrote: one line, cut short, no
 *  address a mail app would make a link of (the full stops of other scripts
 *  as ".", IP addresses too) */
export const defanged = (s: string, n: number): string => {
  const t = oneLine(s.trim().replace(/\s+/g, " "))
    .replace(/[\u3002\uFF0E\uFF61]/g, ".")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, (ip) => ip.replace(/\./g, "[.]"))
    .replace(/\b(?:https?|ftp|mailto):\/*/gi, "")
    .replace(/\bwww\./gi, "www[.]")
    .replace(/([\p{L}\p{N}_-])\.(?=[\p{L}\p{N}-]*\p{L}[\p{L}\p{N}-]*)/gu, "$1[.]");
  return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t;
};
const dayOf = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
const timeOf = (ms: number) => `${dayOf(ms)}, ${new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC`;

// ---------- What waits, in plain words ----------

export interface WhatWaits {
  /** For the subject: "Live payment link" */
  short: string;
  /** For the text: "a live payment link for €12.00 for "Bread box"" */
  what: string;
  /** Who asked: "your AI", or "your app shop" (an app's own live request or rule) */
  asker: string;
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
 *  has it, defanged and cut short. */
export function whatWaits(card: Pick<Card, "payload">): WhatWaits | null {
  const p = (card.payload || {}) as Record<string, any>;
  const action = String(p._action || "");
  if (action === STRIPE_APP_RULE_ACTION) {
    const app = defanged(String(p._app || "?"), 40);
    const allows = defanged(String(p.allows || "send a kind of live request"), 80);
    return { short: "Live Stripe rule", what: `a rule that lets your app ${app} ${allows} on your live Stripe account`, asker: `your app ${app}`, passkey: true };
  }
  if (action !== STRIPE_LIVE_REQUEST_ACTION) return null;
  const held = (p._req || {}) as { method?: string; path?: string; query?: string; body?: string };
  const method = String(held.method || "POST");
  const path = String(held.path || "");
  const params = heldParams({ query: String(held.query || ""), body: String(held.body || "") });
  // An app's own live request (stripe-tools.ts askApproval: _holder app:<name>), else the AI's
  const holder = String(p._holder || "");
  const asker = holder.startsWith("app:") ? `your app ${defanged(holder.split(":")[1] || "?", 40)}` : "your AI";
  const noun = method === "POST" ? NOUNS.find(([re]) => re.test(path))?.[1] : method === "DELETE" ? "a delete on your live Stripe account" : null;
  // Amounts, with the currency the confirm page shows them in (approvalView)
  const currency = (typeof p._currency === "string" && p._currency) || (refundedId(path, params) ? "" : params.get("currency")) || "";
  const amounts = [
    ...new Set(
      [...params].flatMap(([k, v]) => {
        const a = amountShown(params, k, v, currency);
        return a?.known ? [oneLine(a.text)] : [];
      })
    )
  ];
  const listed = amounts.slice(0, 2).join(" and ") + (amounts.length > 2 ? " and more" : "");
  // What is sold, by its name in the request
  const name = [...params].find(([k]) => /product_data\]?\[name\]$/.test(k) || (k === "name" && path === "/v1/products"))?.[1];
  const named = name && name.trim() ? ` for "${defanged(name, 60)}"` : "";
  let what: string;
  if (path === "/v1/coupons" && method === "POST") {
    // A discount, never a charge
    const pct = params.get("percent_off");
    const off = amounts.length ? listed : pct && /^\d{1,3}(\.\d+)?$/.test(pct) ? `${pct}%` : "";
    what = off ? `a coupon worth ${off} off` : "a coupon";
  } else if (noun) {
    // A refund without an amount: all that is left of the payment
    const full = path === "/v1/refunds" && !params.has("amount") ? "a full refund" : noun;
    what = `${full}${amounts.length ? ` for ${listed}` : ""}${named}`;
  } else {
    what = `a live Stripe request (${defanged(`${method} ${path}`, 80)})${amounts.length ? ` for ${listed}` : ""}`;
  }
  const word = noun ? noun.replace(/^an? /, "") : "live Stripe request";
  return { short: word.charAt(0).toUpperCase() + word.slice(1), what, asker, passkey: !sellsOnly(held as any) };
}

// ---------- The email ----------

export interface ConfirmReminderEmail {
  subject: string;
  text: string;
  html: LaidOutHtml;
}

/** One waiting request */
export interface Waiting {
  waits: WhatWaits;
  companyName: string;
  askedAt: number;
  expiresAt: number;
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The email: one request (link: its own page) or several (link: the inbox). */
export function confirmReminderEmail(o: { brand: Brand; firstName: string; items: Waiting[]; link: string; stopUrl: string }): ConfirmReminderEmail {
  // The company's name too: whoever named it, no address a mail app links
  o = { ...o, items: o.items.map((i) => ({ ...i, companyName: defanged(i.companyName, 100) })) };
  const one = o.items.length === 1 ? o.items[0] : null;
  const passkey = o.items.filter((i) => i.waits.passkey).length;
  let paras: string[];
  let list: string[] = [];
  let subject: string;
  if (one) {
    paras = [
      `On ${dayOf(one.askedAt)} ${one.waits.asker} asked for ${one.waits.what}, for ${one.companyName}. It hasn't happened: it waits for your OK.`,
      ...(passkey ? ["Confirming takes your passkey; the page asks for it."] : []),
      `It waits until ${timeOf(one.expiresAt)}. After that it has to be asked again.`
    ];
    subject = `${one.waits.short} for ${one.companyName} waits for your OK`;
  } else {
    const apps = o.items.filter((i) => i.waits.asker !== "your AI").length;
    const who = apps === 0 ? "Your AI" : apps === o.items.length ? "Your apps" : "Your AI and your apps";
    paras = [`${who} asked for these, and they haven't happened: each waits for your OK.`];
    list = o.items.map((i) => `${capital(i.waits.what)}, for ${i.companyName}, until ${timeOf(i.expiresAt)}`);
    subject = `${o.items.length} requests wait for your OK`;
  }
  const after = one
    ? []
    : [passkey === o.items.length ? "Confirming takes your passkey; the page asks for it." : passkey ? "Confirming some of them takes your passkey; the page asks for it." : "", "After its date, each has to be asked again."].filter(Boolean);
  const label = "Check and confirm";
  const linkLine = "Sign in there: the page shows exactly what each does. You can also decline.";
  const stopLine = "At most one of these emails a day.";
  const text = [
    `Hi ${o.firstName},`,
    "",
    ...paras.flatMap((p) => [p, ""]),
    ...(list.length ? [...list.map((l) => `- ${l}`), ""] : []),
    ...after.flatMap((p) => [p, ""]),
    `${label}: ${o.link}`,
    one ? "Sign in there: the page shows exactly what it does. You can also decline it." : linkLine,
    "",
    `${stopLine} Stop these reminders: ${o.stopUrl}`,
    "",
    o.brand.name
  ].join("\n");
  const e = escapeHtml;
  const p = (s: string) => `<p>${s}</p>`;
  const html = emailLayout({
    brand: o.brand,
    bodyHtml:
      p(`Hi ${e(o.firstName)},`) +
      paras.map((s) => p(e(s))).join("") +
      (list.length ? `<ul>${list.map((l) => `<li>${e(l)}</li>`).join("")}</ul>` : "") +
      after.map((s) => p(e(s))).join("") +
      emailButton(o.brand, label, o.link) +
      `<p class="el-muted" style="${MUTED_STYLE}">${e(one ? "Sign in there: the page shows exactly what it does. You can also decline it." : linkLine)}</p>` +
      `<p class="el-muted" style="${MUTED_STYLE}">${e(stopLine)} <a href="${e(o.stopUrl)}" class="el-muted" style="${MUTED_STYLE}">Stop these reminders</a></p>` +
      p(e(o.brand.name))
  });
  return { subject, text, html };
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
  reminded_for: number | null;
  company_name: string;
  company_slug: string | null;
  brand: string | null;
  user_brand: string | null;
  email: string;
  user_name: string | null;
}

export interface WouldSend {
  userId: string;
  email: string;
  /** The confirmations in it */
  confirmationIds: string[];
  what: string[];
  /** The sender: the brand's noreply@ (brand.ts brandMail) */
  from: string;
}

export interface ConfirmReminderRun {
  sent: number;
  /** Who got one (or, in a dry run, would get one) */
  recipients: WouldSend[];
  /** Why the other confirmations weren't in one, counted */
  skipped: Record<string, number>;
}

type RunEnv = Pick<Env, "DB" | "RESEND_API_KEY" | "BETTER_AUTH_SECRET" | "COMPANY_DO" | "EMA_FROM" | "EMA_COMPANIES">;
type Opts = { dryRun?: boolean; pauseMs?: number; readMs?: number; runMs?: number };

/** The daily run (dryRun: who would get one; nothing claimed, marked, closed or sent). */
export async function sendConfirmReminders(env: RunEnv, now = Date.now(), o: Opts = {}): Promise<ConfirmReminderRun> {
  const out: ConfirmReminderRun = { sent: 0, recipients: [], skipped: {} };
  const skip = (why: string, n = 1) => (out.skipped[why] = (out.skipped[why] || 0) + n);
  if (!env.BETTER_AUTH_SECRET || (!o.dryRun && !env.RESEND_API_KEY)) return out;
  // The run's own clock (now can be another day in a test or the dry run)
  const started = Date.now();
  const outOfTime = () => Date.now() - started >= (o.runMs ?? RUN_MS);
  const rows =
    ((
      await env.DB.prepare(
        `SELECT f.id, f.user_id, f.company_id, f.card_id, f.grant_id, f.created_at, f.expires_at, f.reminded_for,
                c.name AS company_name, c.slug AS company_slug, c.brand, u.brand AS user_brand, u.email, u.name AS user_name
         FROM confirmation f
         JOIN "company" c ON c.id = f.company_id AND c.user_id = f.user_id
         JOIN "user" u ON u.id = f.user_id
         WHERE f.kind = 'card' AND f.card_id IS NOT NULL AND f.status = 'pending'
           AND f.created_at <= ?1 AND f.expires_at > ?2
           AND (f.reminded_for IS NULL OR f.reminded_for != f.created_at)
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

  // One read of the company's object per company, whatever its number of rows; READ_MS at most
  const byCompany = new Map<string, Promise<Card[] | null>>();
  const cardsOf = (r: Candidate): Promise<Card[] | null> => {
    if (!byCompany.has(r.company_id)) {
      // Past the run's time: no new read (the next day's run picks it up)
      if (outOfTime()) return Promise.resolve(null);
      const stub = companyDo(env as Env, r.company_id) as unknown as { mcpAppData(c: { id: string; slug: string; name: string }, what: "cards"): Promise<{ cards: Card[] }> };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = stub.mcpAppData({ id: r.company_id, slug: r.company_slug || "", name: r.company_name }, "cards").then(
        (x) => x.cards,
        (e) => (console.log("confirm reminder: cards not read", String((e as Error)?.message || e).slice(0, 120)), null)
      );
      const late = new Promise<null>((res) => (timer = setTimeout(() => res(null), o.readMs ?? READ_MS)));
      byCompany.set(
        r.company_id,
        Promise.race([read, late]).finally(() => clearTimeout(timer))
      );
    }
    return byCompany.get(r.company_id)!;
  };

  // Per founder, in the order of their oldest waiting request
  const byUser = new Map<string, Candidate[]>();
  for (const r of rows) byUser.set(r.user_id, [...(byUser.get(r.user_id) || []), r]);
  for (const list of byUser.values()) {
    if (outOfTime()) {
      skip("out_of_time", list.length);
      continue;
    }
    try {
      const sent = await remindFounder(env, list, now, o, out, cardsOf, skip);
      if (sent && !o.dryRun) await new Promise((res) => setTimeout(res, o.pauseMs ?? SEND_PAUSE_MS));
    } catch (e) {
      skip("error", list.length);
      console.log("confirm reminder failed", String((e as Error)?.message || e).slice(0, 160));
    }
  }
  return out;
}

/** Marked handled for this ask (it won't come back unless asked anew) */
const markHandled = (db: D1Database, r: Candidate) =>
  db.prepare(`UPDATE confirmation SET reminded_for = created_at WHERE id = ? AND created_at = ?`).bind(r.id, r.created_at).run();

/** One founder's waiting requests: at most one email. True when one went out (or would). */
async function remindFounder(
  env: RunEnv,
  list: Candidate[],
  now: number,
  o: Opts,
  out: ConfirmReminderRun,
  cardsOf: (r: Candidate) => Promise<Card[] | null>,
  skip: (why: string, n?: number) => void
): Promise<boolean> {
  const first = list[0];
  const to = (first.email || "").trim();
  if (!to) return skip("no_recipient", list.length), false;
  const items: { r: Candidate; waits: WhatWaits }[] = [];
  for (const r of list) {
    const cards = await cardsOf(r);
    if (!cards) {
      skip("cards_unavailable");
      continue;
    }
    const card = cards.find((c) => c.id === r.card_id);
    if (!card || card.status !== "pending") {
      // Decided meanwhile (in the chat, by its link): its inbox entry closes, as /approvals does
      if (!o.dryRun) await closeCardConfirmation(env.DB, r.company_id, r.card_id, "done");
      skip("not_waiting");
      continue;
    }
    const waits = whatWaits(card);
    // Its page confirms only while the connection that asked is still there
    const grant = waits && r.grant_id ? await usableGrant(env, r.grant_id).catch(() => undefined) : null;
    const why = !waits ? "not_money" : grant === undefined ? "grant_unreadable" : !grant || grant.user_id !== r.user_id ? "connection_gone" : null;
    if (why) {
      // For good, for this ask: not looked at again every day (a database hiccup is tried again)
      if (why !== "grant_unreadable" && !o.dryRun) await markHandled(env.DB, r);
      skip(why);
      continue;
    }
    items.push({ r, waits: waits! });
  }
  if (!items.length) return false;

  // The brand: the companies' own, or the founder's when they differ
  const brands = new Set(items.map((i) => brandOf(i.r.brand).name));
  const brand = brands.size === 1 ? brandOf(items[0].r.brand) : brandOf(first.user_brand);
  const recipient = (got: typeof items): WouldSend => ({ userId: first.user_id, email: to, confirmationIds: got.map((i) => i.r.id), what: got.map((i) => i.waits.what), from: `${brand.name} <${brandMail(brand).platformFrom}>` });
  if (o.dryRun) {
    out.recipients.push(recipient(items));
    return true;
  }

  // Claim each (one statement: two runs at once send one; still pending and
  // the same ask now, so nothing just decided goes in); given back only when
  // nothing can have gone out
  const claimed: typeof items = [];
  let keep = false;
  try {
    for (const i of items) {
      const row = await env.DB.prepare(
        `UPDATE confirmation SET reminded_for = created_at
          WHERE id = ?1 AND status = 'pending' AND created_at = ?2 AND expires_at > ?3 AND (reminded_for IS NULL OR reminded_for != created_at)
          RETURNING id`
      )
        .bind(i.r.id, i.r.created_at, now + LEFT_MS)
        .first();
      if (row) claimed.push(i);
      else skip("claimed_elsewhere");
    }
    if (!claimed.length) return false;
    if (!(await reserveDailyCap(env.DB, "confirm_reminder_email"))) return skip("cap", claimed.length), false;
    const stop = await stopUrl(env.BETTER_AUTH_SECRET, first.user_id, brand);
    const site = `https://${brand.siteDomain}`;
    const mail = confirmReminderEmail({
      brand,
      firstName: firstName(first.user_name),
      items: claimed.map((i) => ({ waits: i.waits, companyName: i.r.company_name, askedAt: i.r.created_at, expiresAt: i.r.expires_at })),
      link: claimed.length === 1 ? confirmUrl(site, claimed[0].r.id) : inboxUrl(site),
      stopUrl: stop
    });
    const key = await sha256Hex(claimed.map((i) => `${i.r.id}:${i.r.created_at}`).join(","));
    // From here on it may go out: the claims stay, whatever the answer
    keep = true;
    const got = await platformEmailOutcome(
      env.RESEND_API_KEY,
      // Already in the brand: sent as is (the company's name is never rewritten)
      { to, subject: mail.subject, text: mail.text, html: mail.html, brand, textIsData: true, headers: { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } },
      `confirm-reminder-${key.slice(0, 40)}`
    );
    if (got !== "sent") return skip(got === "refused" ? "send_refused" : "send_unknown", claimed.length), false;
    out.sent++;
    out.recipients.push(recipient(claimed));
    return true;
  } finally {
    // Every claim made, also when a later one threw: back when nothing can have gone out
    if (!keep) {
      for (const i of claimed) {
        await env.DB.prepare(`UPDATE confirmation SET reminded_for = ?1 WHERE id = ?2 AND created_at = ?3 AND reminded_for = created_at`)
          .bind(i.r.reminded_for, i.r.id, i.r.created_at)
          .run()
          .catch(() => {});
      }
    }
  }
}

/** A sample of the texts (the admin's preview), with made-up values: one request, and several. */
export async function sampleConfirmReminders(secret: string, brand: Brand): Promise<ConfirmReminderEmail[]> {
  const site = `https://${brand.siteDomain}`;
  const stop = await stopUrl(secret, "sample", brand);
  const askedAt = Date.parse("2026-12-24T09:12:00Z");
  const at = (waits: WhatWaits, companyName = "Sample Bakery"): Waiting => ({ waits, companyName, askedAt, expiresAt: askedAt + 7 * DAY });
  const link = whatWaits({
    payload: {
      _action: STRIPE_LIVE_REQUEST_ACTION,
      _req: { method: "POST", path: "/v1/payment_links", query: "", body: "line_items[0][quantity]=1&line_items[0][price_data][currency]=eur&line_items[0][price_data][unit_amount]=1200&line_items[0][price_data][product_data][name]=Bread%20box" }
    }
  })!;
  const refund = whatWaits({ payload: { _action: STRIPE_LIVE_REQUEST_ACTION, _currency: "eur", _req: { method: "POST", path: "/v1/refunds", query: "", body: "payment_intent=pi_sample&amount=2500" } } })!;
  const rule = whatWaits({ payload: { _action: STRIPE_APP_RULE_ACTION, _app: "shop", allows: "issue refunds" } })!;
  return [
    confirmReminderEmail({ brand, firstName: "Sam", items: [at(link)], link: confirmUrl(site, "cf_SAMPLE0000000000"), stopUrl: stop }),
    confirmReminderEmail({ brand, firstName: "Sam", items: [at(link), at(refund), at(rule, "Second Shop")], link: inboxUrl(site), stopUrl: stop })
  ];
}
