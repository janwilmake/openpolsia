// The notice mailer (research/notice-mailer.md): one email to every
// account about a change to the terms, the prices or who runs the service
// (terms §16 and the privacy page promise 30 days' notice). Admin only
// (admin.ts checks the admin and writes the audit line, then calls
// handleNoticesAdmin). Nothing sends by itself: every batch is an admin
// call with the text's hash from the dry run.
//
// A notice is contractual, not marketing: it goes to every user with an
// account, also to those who stopped our reminders (weekly_review_stop),
// and it has no unsubscribe link or List-Unsubscribe header. That stop is
// a separate flag that this never reads or changes, so a marketing
// opt-out stays exactly as it was.
//
// Who gets it (recipients): every row in "user" (a deleted account has no
// row: trials are deleted, and account deletion deletes the user), except
// the eval users and agent-trial placeholders (evals.ts notEvalUser),
// addresses that aren't one valid address or are on a .invalid domain,
// and addresses on the platform's suppression list (outreach.ts: hard
// bounces, complaints, Resend's suppressions; skipped and logged, as they
// would only bounce or complain again). From the brand the user signed up
// on (user.brand: the sender's name and {{brand}}, {{site}}), from that
// brand's noreply@ like all platform mail (noreply@firmkit.ai for Firmkit,
// brand.ts brandMail), replies to a person (reply_to).
//
// The template (markdown) has placeholders and blocks:
//   {{first_name}} {{brand}} {{site}} {{apps_domain}} {{companies}}
//   {{plan_companies}} {{plan_monthly_old}} {{plan_companies_new}} {{plan_monthly_new}}
//   {{credit_usd}} (pricing v3's credit when the plan ends: only for paid)
//   {{#if paid_one}} ... {{/if}}  {{#unless free}} ... {{/unless}}
//   flags: free, paid, paid_one, paid_many, unpaid, firmkit, openpolsia,
//   moves (the account is W's and moves to the BV: entity.ts)
// A variant is the brand and the plan: free; paid_one or paid_many (an
// active subscription: it paid for its period, so it gets pricing v3's
// credit, v3-subscribers.ts); unpaid (a live subscription whose period
// isn't paid: trialing, past due, unpaid, incomplete, paused: no credit). The
// values are put in after the markdown is turned into text and HTML, so a
// name can't add a link; a first name that isn't one plain word is
// "there". Text left in [brackets] (an unfilled "[move date]") stops the
// send unless allowBrackets.
//
// Sending (sendNotice), per admin call at most NOTICE_LIMITS.perCall:
// - the stored text's hash must match `confirm` (from the dry run);
// - not while the shared circuit breaker is tripped (app-mail.ts) or the
//   notice is paused; within the platform's daily cap (caps.ts
//   notice_email); one after the other, each in a slot of app email's 6 a
//   second (sendSlot), so sign-in and alert mail keep the rest of Resend's rate;
// - one notice_send row per notice and user is claimed before the send
//   (the primary key): a second call or a retry never sends it again.
//   Resend's Idempotency-Key notice:<id>:<user> covers a crash between the
//   send and the row's update (24 hours: a claim older than 23 hours is not
//   retried by itself);
// - the stop: Resend's webhook (app-mail.ts handleOutboundEvent) marks the
//   row delivered, bounced, complained, suppressed or dropped and counts
//   hard bounces and complaints on the notice; at NOTICE_STOP the notice
//   pauses and the owner gets an alert. Resume is an admin call that
//   starts the count again.
// - sent: user_terms gets the notice's terms version as notified
//   (terms-versions.ts).
import { EARLY_BUILDER_MONTHS } from "./pricing";
import { ALL_BRANDS, brandMail, brandOf, type Brand } from "./brand";
import { reserveDailyCap } from "./caps";
import { sha256Hex } from "./encode";
import { BV_ALL_FROM, bvFrom, bvSignsUp, day, madeUnderW } from "./entity";
import { notEvalUser } from "./evals";
import { emailLayout, writtenOut, type LaidOutHtml } from "./email-layout";
import { alertOwner } from "./owner-alert";
import { escapeHtml, noStoreJson as json, type Env } from "./types";
import { getVersion, recordNotified, VERSION_ID } from "./terms-versions";
import { resendSend, singleAddress, undeliverable } from "../capabilities/email/mail";
import { addressHash } from "../capabilities/email/outreach";
import { breakerTripped, sendSlot } from "../capabilities/email/app-mail";
import { PLAN_MOVE_MIN_COMPANIES, PLAN_MOVE_UNIT_CENTS } from "../capabilities/payments/plan-move";

export const NOTICE_KIND = "notice";
/** A notice id (also a Resend tag value: letters, digits, - and _ only) */
export const NOTICE_ID = /^[a-z0-9][a-z0-9-]{2,59}$/;
export const DEFAULT_REPLY_TO = "jan@firmkit.ai";

export const NOTICE_LIMITS = {
  /** Emails per admin call (default and most) */
  perCallDefault: 25,
  perCall: 50,
  subjectChars: 200,
  bodyChars: 20_000,
  /** A claim this old without an answer is tried again (a crashed call)... */
  staleClaimMs: 10 * 60_000,
  /** ...but only within Resend's idempotency window */
  idempotencyMs: 23 * 3600_000,
  /** Tries of one email in all (a failed one is tried again in a later call) */
  attempts: 3
};

/** When a notice pauses itself: hard bounces or complaints since the last
 *  resume, at least the count and at least the share of the sends. Resend
 *  closes an account above 4% bounces or 0.08% complaints. */
export const NOTICE_STOP = { bounces: 5, bounceRate: 0.02, complaints: 2, complaintRate: 0.001 };

/** stripe.ts LIVE_SUBSCRIPTION_STATES (not imported: that module brings Stripe's SDK) */
const LIVE_STATES = ["active", "trialing", "past_due", "unpaid", "incomplete", "paused"];

export const PLACEHOLDERS = ["first_name", "brand", "site", "apps_domain", "companies", "plan_companies", "plan_monthly_old", "plan_companies_new", "plan_monthly_new", "credit_usd"] as const;
export const FLAGS = ["free", "paid", "paid_one", "paid_many", "unpaid", "firmkit", "openpolsia", "moves"] as const;
type Placeholder = (typeof PLACEHOLDERS)[number];
type Flag = (typeof FLAGS)[number];
export type PlanGroup = "free" | "paid_one" | "paid_many" | "unpaid";

export interface Recipient {
  userId: string;
  email: string;
  name: string;
  brand: Brand;
  /** Companies they own (eval companies not counted) */
  companies: number;
  plan: PlanGroup;
  /** Companies on their subscription (0 without one) */
  planCompanies: number;
  /** Their price per company a month in cents (plan_unit_cents; null: the old $50) */
  planUnitCents: number | null;
  /** Made under W (entity.ts madeUnderW): the notice tells them their contract moves */
  moves: boolean;
}

export interface NoticeRow {
  id: string;
  subject: string;
  body: string;
  reply_to: string | null;
  terms_version: string | null;
  status: "draft" | "sending" | "paused" | "done";
  pause_reason: string | null;
  sent: number;
  bounced: number;
  complained: number;
  base_sent: number;
  base_bounced: number;
  base_complained: number;
  created_at: string;
  created_by: string | null;
  updated_at: string;
}

type Draft = Pick<NoticeRow, "subject" | "body" | "reply_to" | "terms_version">;

// ---------- The template ----------

const usd = (cents: number) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;

/** A first name we can put in an email: the first word of the name when it
 *  is one plain word (letters, ' and -), else "there". */
export function firstName(name: string | null | undefined): string {
  const w = String(name || "").trim().split(/\s+/)[0] || "";
  return /^[\p{L}\p{M}][\p{L}\p{M}'’-]{0,39}$/u.test(w) ? w : "there";
}

export function valuesFor(r: Recipient): { values: Record<Placeholder, string>; flags: Record<Flag, boolean>; variant: string } {
  const n = r.planCompanies;
  const newCount = Math.max(PLAN_MOVE_MIN_COMPANIES, n);
  const values: Record<Placeholder, string> = {
    first_name: firstName(r.name),
    brand: r.brand.name,
    site: r.brand.siteDomain,
    apps_domain: r.brand.appsDomain,
    companies: String(r.companies),
    plan_companies: String(n),
    plan_monthly_old: usd((r.planUnitCents ?? 5000) * n),
    plan_companies_new: String(newCount),
    plan_monthly_new: usd(PLAN_MOVE_UNIT_CENTS * newCount),
    // Pricing v3: the credit when the plan ends (v3-subscribers.ts: EARLY_BUILDER_MONTHS of the fee they pay now)
    credit_usd: usd((r.planUnitCents ?? 5000) * n * EARLY_BUILDER_MONTHS)
  };
  const flags: Record<Flag, boolean> = {
    free: r.plan === "free",
    paid: r.plan === "paid_one" || r.plan === "paid_many",
    paid_one: r.plan === "paid_one",
    paid_many: r.plan === "paid_many",
    unpaid: r.plan === "unpaid",
    firmkit: r.brand.id === "firmkit",
    openpolsia: r.brand.id === "openpolsia",
    moves: r.moves
  };
  return { values, flags, variant: `${r.brand.id}/${r.plan}${r.moves ? "" : "/bv"}` };
}

/** The blocks chosen; placeholders left in. Errors: an unknown flag, a
 *  block that doesn't close, a nested block. */
function chooseBlocks(tpl: string, flags: Record<Flag, boolean>): { text: string } | { error: string } {
  const errors: string[] = [];
  const text = tpl.replace(/\{\{#(if|unless) ([a-z_]+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_m, kind: string, flag: string, inner: string) => {
    if (!(FLAGS as readonly string[]).includes(flag)) errors.push(`unknown flag "${flag}" (one of ${FLAGS.join(", ")})`);
    if (/\{\{[#/]/.test(inner)) errors.push("blocks can't be nested");
    const on = !!flags[flag as Flag];
    return (kind === "if" ? on : !on) ? inner : "";
  });
  if (/\{\{[#/]/.test(text)) errors.push("a block that doesn't open or close ({{#if x}} ... {{/if}})");
  return errors.length ? { error: errors.join("; ") } : { text };
}

const SENTINEL = (i: number) => `\u0000${i}\u0000`;

/** Inline markdown of one line, as HTML: **bold**, [text](https://...), and
 *  "The new terms: https://...", whose words become the link (the template's
 *  own: never with a value in them). Any other address stays written out,
 *  which saveNotice refuses. The line is escaped first. */
function inlineHtml(line: string): string {
  let s = escapeHtml(line);
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  // Markdown links aside first, so a URL in a link's text isn't linked again
  const links: string[] = [];
  s = s.replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, (_m, t: string, u: string) => `\u0001${links.push(`<a href="${u}">${t}</a>`) - 1}\u0001`);
  s = s.replace(/(^|[.?!]\s+)([^.?!:\u0000\u0001]{1,60}): (https:\/\/[^\s<)\u0001]+[^\s<).,;:!?\u0001])/g, (m, pre: string, words: string, u: string, at: number, all: string) => `${pre}\u0001${links.push(`<a href="${u}">${words}</a>`) - 1}\u0001${pre && at + m.length === all.length ? "." : ""}`);
  s = s.replace(/(^|[\s(])(https:\/\/[^\s<)\u0001]+[^\s<).,;:!?\u0001])/g, (_m, pre: string, u: string) => `${pre}<a href="${u}">${u}</a>`);
  return s.replace(/\u0001(\d+)\u0001/g, (_m, i: string) => links[Number(i)]);
}

function inlineText(line: string): string {
  return line.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, (_m, t: string, u: string) => (t === u ? u : `${t} (${u})`));
}

/** Markdown (paragraphs, "- " lists, **bold**, links) as text and as the
 *  HTML of the email's body (email-layout.ts puts the rest around it). */
export function markdownToMail(md: string): { text: string; html: string } {
  const blocks = md.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim().split(/\n\s*\n/);
  const text = blocks.map((b) => b.split("\n").map(inlineText).join("\n")).join("\n\n") + "\n";
  const html = blocks
    .map((b) => {
      const lines = b.split("\n");
      const isItem = (l: string) => /^\s*- /.test(l);
      const list = (items: string[]) => `<ul>${items.map((l) => `<li>${inlineHtml(l.replace(/^\s*- /, ""))}</li>`).join("")}</ul>`;
      if (lines.every(isItem)) return list(lines);
      // A lead-in line or two, then the list ("From 1 February 2027:\n- ...")
      const first = lines.findIndex(isItem);
      if (first > 0 && lines.slice(first).every(isItem)) return `<p>${lines.slice(0, first).map(inlineHtml).join("<br>")}</p>${list(lines.slice(first))}`;
      if (lines.length === 1 && /^#{1,3} /.test(lines[0])) return `<p><strong>${inlineHtml(lines[0].replace(/^#{1,3} /, ""))}</strong></p>`;
      return `<p>${lines.map(inlineHtml).join("<br>")}</p>`;
    })
    .join("\n");
  return {
    text,
    html
  };
}

/** Text left in [brackets] that isn't a link: an unfilled placeholder. */
export function unfilled(text: string): string[] {
  return [...new Set([...text.matchAll(/\[([A-Za-z][^\]\n]{0,60})\](?!\()/g)].map((m) => `[${m[1]}]`))];
}

export interface Rendered {
  subject: string;
  text: string;
  html: LaidOutHtml;
  variant: string;
  unfilled: string[];
}

/** One recipient's email, or the template's error. */
export function renderNotice(n: Pick<Draft, "subject" | "body">, r: Recipient): Rendered | { error: string } {
  const { values, flags, variant } = valuesFor(r);
  const subj = chooseBlocks(n.subject, flags);
  const body = chooseBlocks(n.body, flags);
  if ("error" in subj) return { error: `subject: ${subj.error}` };
  if ("error" in body) return { error: `body: ${body.error}` };
  const used: string[] = [];
  const unknown = new Set<string>();
  const mark = (s: string) =>
    s.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_m, k: string) => {
      if (!(PLACEHOLDERS as readonly string[]).includes(k)) {
        unknown.add(k);
        return "";
      }
      used.push(values[k as Placeholder]);
      return SENTINEL(used.length - 1);
    });
  const subjectMarked = mark(subj.text);
  const bodyMarked = mark(body.text);
  if (unknown.size) return { error: `unknown placeholder ${[...unknown].map((k) => `{{${k}}}`).join(", ")} (known: ${PLACEHOLDERS.join(", ")})` };
  const fill = (s: string, esc: boolean) => s.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => (esc ? escapeHtml(used[Number(i)]) : used[Number(i)]));
  const mail = markdownToMail(bodyMarked);
  const subject = fill(subjectMarked, false).replace(/\s+/g, " ").trim().slice(0, NOTICE_LIMITS.subjectChars);
  const text = fill(mail.text, false);
  const html = emailLayout({ brand: r.brand, bodyHtml: fill(mail.html, true), bv: !r.moves, why: `You get this because you have a ${r.brand.name} account.` });
  return { subject, text, html, variant, unfilled: unfilled(`${subject}\n${text}`) };
}

/** The first address a reader would see written out, in any brand and plan, or null */
function addressShown(n: Pick<Draft, "subject" | "body">): string | null {
  for (const brand of ALL_BRANDS)
    for (const plan of ["free", "paid_one", "paid_many", "unpaid"] as PlanGroup[])
      for (const moves of [true, false]) {
        const r = renderNotice(n, { userId: "", email: "", name: "Ann", brand, companies: 2, plan, planCompanies: plan === "free" ? 0 : 2, planUnitCents: null, moves });
        const shown = "error" in r ? [] : writtenOut(r.html);
        if (shown.length) return shown[0];
      }
  return null;
}

/** What a send must confirm: the text as stored, the pages of its terms
 *  version as published (a version can be published again in place until a
 *  send is claimed, terms-versions.ts: that needs a new dry run), and the
 *  dates of the move to the BV, which decide who gets the line on it. */
export async function noticeHash(env: Pick<Env, "DB" | "BV_FROM">, n: Draft): Promise<string> {
  const v = n.terms_version ? await getVersion(env.DB, n.terms_version) : null;
  return (await sha256Hex(JSON.stringify([n.subject, n.body, n.reply_to || "", n.terms_version || "", v?.terms_hash || "", v?.privacy_hash || "", env.BV_FROM || "", BV_ALL_FROM]))).slice(0, 16);
}

const MOVES_BLOCK = /\{\{#if moves\}\}([\s\S]*?)\{\{\/if\}\}/g;

/** Why a text can't tell people about the BV, or null. Until every account
 *  has moved, the BV's name belongs in the moves block (only accounts that
 *  move get it), with the code's date: that block is what the send checks. */
export function moveProblem(n: Pick<Draft, "subject" | "body">, now = Date.now()): string | null {
  const blocks = [...n.body.matchAll(MOVES_BLOCK)].map((m) => m[1]);
  const date = day(Date.parse(BV_ALL_FROM));
  if (blocks.length && !blocks.some((b) => b.includes(date))) return `The {{#if moves}} block must name the date accounts move: ${date} (entity.ts BV_ALL_FROM)`;
  if (now < Date.parse(BV_ALL_FROM) && /Wilmake\s+B\.?\s?V\b/i.test(`${n.subject}\n${n.body.replace(MOVES_BLOCK, "")}`))
    return `Until ${date} name Wilmake B.V. only inside {{#if moves}} ... {{/if}}, with that date: accounts that don't move don't get it, and the send checks the 30 days`;
  return null;
}

// ---------- Recipients ----------

export interface Excluded {
  invalid: number;
  suppressed: number;
}

/** Every account that gets the notice, and how many were left out (eval
 *  and trial users aren't counted). Suppressed ones are listed apart: the
 *  send logs them as skipped. */
export async function noticeRecipients(
  env: Pick<Env, "DB" | "OUTREACH_HASH_KEY" | "BV_FROM">
): Promise<{ recipients: Recipient[]; suppressed: Recipient[]; excluded: Excluded; suppressionChecked: boolean }> {
  const rows = ((
    await env.DB.prepare(
      `SELECT u.id, u.email, u.name, u.brand, u."createdAt" AS created_at,
              (SELECT COUNT(*) FROM "company" c WHERE c.user_id = u.id AND NOT EXISTS (SELECT 1 FROM eval_company e WHERE e.id = c.id)) AS companies,
              b.subscription_status, b.subscribed_company_count, b.plan_unit_cents
         FROM "user" u LEFT JOIN user_billing b ON b.user_id = u.id
        WHERE ${notEvalUser("u.id")}
        ORDER BY u."createdAt", u.id`
    ).all<any>()
  ).results ?? []) as any[];
  const recipients: Recipient[] = [];
  const suppressed: Recipient[] = [];
  const excluded: Excluded = { invalid: 0, suppressed: 0 };
  // The platform's suppression list, all of it (it is small: hashed
  // addresses). Not readable, or entries without the key to compare them:
  // not checked, and the send refuses (fail closed)
  let checked = true;
  const listed = new Set(
    (
      ((await env.DB.prepare(`SELECT address_hash FROM mail_suppression`)
        .all<{ address_hash: string }>()
        .catch(() => {
          checked = false;
          return { results: [] };
        })).results ?? []) as { address_hash: string }[]
    ).map((r) => r.address_hash)
  );
  if (listed.size && !env.OUTREACH_HASH_KEY) checked = false;
  for (const u of rows) {
    const email = singleAddress(String(u.email || ""));
    if (!email || undeliverable(email)) {
      excluded.invalid++;
      continue;
    }
    // A live subscription (stripe.ts LIVE_SUBSCRIPTION_STATES). Only an
    // active one paid for its period: pricing v3 credits only those
    // (v3-subscribers.ts), so the others are "unpaid" (no credit text)
    const status = String(u.subscription_status || "");
    const live = LIVE_STATES.includes(status);
    const n = live ? Math.max(1, Number(u.subscribed_company_count) || 0) : 0;
    const r: Recipient = {
      userId: String(u.id),
      email,
      name: String(u.name || ""),
      brand: brandOf(u.brand),
      companies: Number(u.companies) || 0,
      plan: !live ? "free" : status !== "active" ? "unpaid" : n >= 2 ? "paid_many" : "paid_one",
      planCompanies: n,
      planUnitCents: u.plan_unit_cents === null || u.plan_unit_cents === undefined ? null : Number(u.plan_unit_cents),
      moves: madeUnderW(env, String(u.created_at || ""))
    };
    const hash = listed.size ? await addressHash(env.OUTREACH_HASH_KEY, email) : null;
    if (hash && listed.has(hash)) {
      excluded.suppressed++;
      suppressed.push(r);
    } else recipients.push(r);
  }
  return { recipients, suppressed, excluded, suppressionChecked: checked };
}

// ---------- Notices ----------

export async function getNotice(db: D1Database, id: string): Promise<NoticeRow | null> {
  return (await db.prepare(`SELECT * FROM notice WHERE id = ?`).bind(id).first<NoticeRow>()) ?? null;
}

/** A draft from a request body, checked. */
async function draftFrom(db: D1Database, b: Record<string, any>): Promise<Draft | { error: string }> {
  const subject = typeof b.subject === "string" ? b.subject.trim() : "";
  const body = typeof b.body === "string" ? b.body : "";
  if (!subject || subject.length > NOTICE_LIMITS.subjectChars || /[\r\n]/.test(subject)) return { error: `subject: one line, at most ${NOTICE_LIMITS.subjectChars} characters` };
  if (!body.trim() || body.length > NOTICE_LIMITS.bodyChars) return { error: `body: the markdown template, at most ${NOTICE_LIMITS.bodyChars} characters` };
  const replyTo = b.replyTo === undefined || b.replyTo === null ? DEFAULT_REPLY_TO : singleAddress(String(b.replyTo));
  if (!replyTo || String(b.replyTo ?? DEFAULT_REPLY_TO).includes("<")) return { error: "replyTo: one email address" };
  const termsVersion = typeof b.termsVersion === "string" && b.termsVersion ? b.termsVersion : null;
  if (termsVersion && (!VERSION_ID.test(termsVersion) || !(await getVersion(db, termsVersion)))) return { error: `termsVersion: ${termsVersion} isn't published (POST /admin/api/terms first)` };
  return { subject, body, reply_to: replyTo, terms_version: termsVersion };
}

/** Create a notice or change its draft. Once anything was sent (or
 *  claimed) for it, its text is fixed: make a new notice. */
export async function saveNotice(env: Pick<Env, "DB" | "BV_FROM">, b: Record<string, any>, by: string, now = Date.now()): Promise<{ notice: NoticeRow; hash: string } | { error: string; status: number }> {
  const db = env.DB;
  const id = typeof b.id === "string" ? b.id.trim() : "";
  if (!NOTICE_ID.test(id)) return { error: "id: lowercase letters, digits and -, 3 to 60 (e.g. terms-2027-02)", status: 400 };
  const d = await draftFrom(db, b);
  if ("error" in d) return { error: d.error, status: 400 };
  const move = moveProblem(d, now);
  if (move) return { error: move, status: 400 };
  const shown = addressShown(d);
  if (shown) return { error: `The words are the link, not the address: write [words](${shown})`, status: 400 };
  const started = await db.prepare(`SELECT 1 AS x FROM notice_send WHERE notice_id = ? LIMIT 1`).bind(id).first();
  if (started) return { error: "This notice has sends: its text can't change. Make a new notice.", status: 409 };
  const iso = new Date(now).toISOString();
  await db
    .prepare(
      `INSERT INTO notice (id, subject, body, reply_to, terms_version, status, created_at, created_by, updated_at) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET subject = excluded.subject, body = excluded.body, reply_to = excluded.reply_to, terms_version = excluded.terms_version, updated_at = excluded.updated_at
         WHERE NOT EXISTS (SELECT 1 FROM notice_send WHERE notice_id = excluded.id)`
    )
    .bind(id, d.subject, d.body, d.reply_to, d.terms_version, iso, by, iso)
    .run();
  const notice = (await getNotice(db, id))!;
  return { notice, hash: await noticeHash(env, notice) };
}

/** The dry run: who would get it (counts per brand and variant, and the
 *  list when asked), what is already done, and one rendered email per
 *  variant. Nothing is written. */
export async function dryRun(
  env: Pick<Env, "DB" | "OUTREACH_HASH_KEY" | "BV_FROM">,
  n: Draft & { id?: string },
  opts: { list?: boolean; sampleUser?: string } = {}
): Promise<Record<string, unknown>> {
  const { recipients, suppressed, excluded, suppressionChecked } = await noticeRecipients(env);
  const done = new Map<string, string>();
  if (n.id) {
    const rows = ((await env.DB.prepare(`SELECT user_id, status FROM notice_send WHERE notice_id = ?`).bind(n.id).all<{ user_id: string; status: string }>()).results ?? []) as { user_id: string; status: string }[];
    for (const r of rows) done.set(r.user_id, r.status);
  }
  const perBrand: Record<string, number> = {};
  const perVariant: Record<string, number> = {};
  const samples: Record<string, Rendered & { forUser: string }> = {};
  const errors: Record<string, string> = {};
  const unfilledAll = new Set<string>();
  for (const r of recipients) {
    perBrand[r.brand.id] = (perBrand[r.brand.id] || 0) + 1;
    const out = renderNotice(n, r);
    if ("error" in out) {
      errors[valuesFor(r).variant] = out.error;
      continue;
    }
    perVariant[out.variant] = (perVariant[out.variant] || 0) + 1;
    for (const u of out.unfilled) unfilledAll.add(u);
    if (!samples[out.variant] || r.userId === opts.sampleUser) samples[out.variant] = { ...out, forUser: r.userId };
  }
  const move = moveProblem(n);
  const status: Record<string, number> = {};
  for (const s of done.values()) status[s] = (status[s] || 0) + 1;
  const pending = recipients.filter((r) => !done.has(r.userId)).length;
  return {
    dryRun: true,
    ...(n.id ? { id: n.id } : {}),
    hash: await noticeHash(env, n),
    recipients: recipients.length,
    perBrand,
    perVariant,
    ...(suppressionChecked ? {} : { warning: "The platform's suppression list couldn't be checked (unreadable, or OUTREACH_HASH_KEY missing): the send refuses until it can" }),
    excluded: { ...excluded, note: "invalid: no valid address or a .invalid one; suppressed: on the platform's bounce/complaint list (logged as skipped). Eval and trial users are never counted." },
    ...(n.id ? { pending, log: status } : {}),
    ...(move ? { refused: move } : {}),
    ...(Object.keys(errors).length ? { errors } : {}),
    ...(unfilledAll.size ? { unfilled: [...unfilledAll] } : {}),
    samples,
    ...(opts.list
      ? {
          list: recipients.map((r) => ({ user: r.userId, email: r.email, brand: r.brand.id, variant: valuesFor(r).variant, ...(done.has(r.userId) ? { status: done.get(r.userId) } : {}) })),
          suppressedList: suppressed.map((r) => ({ user: r.userId, email: r.email, brand: r.brand.id }))
        }
      : {})
  };
}

/** Why the notice must stop now, or null: its hard bounces or complaints
 *  since the last resume. */
export function stopReason(n: Pick<NoticeRow, "sent" | "bounced" | "complained" | "base_sent" | "base_bounced" | "base_complained">): string | null {
  const sent = Math.max(0, n.sent - n.base_sent);
  const bounced = Math.max(0, n.bounced - n.base_bounced);
  const complained = Math.max(0, n.complained - n.base_complained);
  if (bounced >= Math.max(NOTICE_STOP.bounces, Math.ceil(NOTICE_STOP.bounceRate * sent))) return `${bounced} hard bounces of ${sent} sent`;
  if (complained >= Math.max(NOTICE_STOP.complaints, Math.ceil(NOTICE_STOP.complaintRate * sent))) return `${complained} spam complaints of ${sent} sent`;
  return null;
}

async function pauseNotice(env: Pick<Env, "DB" | "ADMIN_EMAILS" | "RESEND_API_KEY">, id: string, reason: string, now = Date.now()): Promise<boolean> {
  const row = await env.DB.prepare(`UPDATE notice SET status = 'paused', pause_reason = ?, updated_at = ? WHERE id = ? AND status <> 'paused' RETURNING id`)
    .bind(reason.slice(0, 300), new Date(now).toISOString(), id)
    .first();
  if (row) {
    await alertOwner(
      env,
      `notice_pause:${id}`,
      `Notice ${id} paused`,
      `<p>The notice <b>${escapeHtml(id)}</b> stopped sending: ${escapeHtml(reason)}.</p><p>Look at its log (GET /admin/api/notices/${escapeHtml(id)}/log?status=bounced), then resume: POST /admin/api/notices/${escapeHtml(id)}/resume.</p>`,
      3600_000
    ).catch(() => false);
  }
  return !!row;
}

/** A batch of the notice (admin). */
export async function sendNotice(
  env: Env,
  id: string,
  opts: { confirm?: unknown; limit?: unknown; allowBrackets?: unknown; retryUsers?: unknown },
  now = Date.now
): Promise<{ status: number; body: Record<string, unknown> }> {
  const n = await getNotice(env.DB, id);
  if (!n) return { status: 404, body: { error: "No such notice" } };
  if (!env.RESEND_API_KEY) return { status: 400, body: { error: "RESEND_API_KEY isn't set" } };
  if (n.status === "paused") return { status: 409, body: { error: `Paused: ${n.pause_reason || "by the admin"}. Resume first.` } };
  const hash = await noticeHash(env, n);
  if (opts.confirm !== hash) return { status: 409, body: { error: "confirm: the hash from this notice's dry run (the text or its terms version changed, or a date of the move, or none was given)", hash } };
  if (await breakerTripped(env.DB)) return { status: 409, body: { error: "The email circuit breaker is tripped (GET /admin/api/app-mail): nothing goes out until it is reset" } };
  const reason = stopReason(n);
  if (reason) {
    await pauseNotice(env, id, reason, now());
    return { status: 409, body: { error: `Paused: ${reason}` } };
  }
  const limit = Math.min(NOTICE_LIMITS.perCall, Math.max(1, Math.floor(Number(opts.limit) || NOTICE_LIMITS.perCallDefault)));
  const { recipients, suppressed, suppressionChecked } = await noticeRecipients(env);
  if (!suppressionChecked) return { status: 409, body: { error: "The platform's suppression list can't be checked (unreadable, or OUTREACH_HASH_KEY missing): nothing goes to addresses that bounced or complained, so nothing goes out" } };

  // Every variant must render, and nothing left in brackets
  const renders = new Map<string, Rendered>();
  for (const r of recipients) {
    const out = renderNotice(n, r);
    if ("error" in out) return { status: 400, body: { error: out.error } };
    if (out.unfilled.length && opts.allowBrackets !== true) return { status: 400, body: { error: `Unfilled: ${out.unfilled.join(", ")} (fill them in, or allowBrackets: true)` } };
    renders.set(r.userId, out);
  }
  const iso = () => new Date(now()).toISOString();
  await env.DB.prepare(`UPDATE notice SET status = 'sending', updated_at = ? WHERE id = ? AND status IN ('draft', 'done')`).bind(iso(), id).run();

  // A person checked Resend's log: these weren't sent, try them again (a
  // fresh first time: the old idempotency key is spent or expired)
  if (Array.isArray(opts.retryUsers)) {
    for (const u of opts.retryUsers.slice(0, 200)) {
      if (typeof u !== "string" || u.length > 200) continue;
      await env.DB.prepare(`UPDATE notice_send SET status = 'failed', retry_safe = 1, attempts = 0, error = 'checked, not sent: retry', at = ?, updated_at = ? WHERE notice_id = ? AND user_id = ? AND status IN ('failed', 'claimed')`)
        .bind(iso(), iso(), id, u)
        .run();
    }
  }

  // Suppressed addresses: logged as skipped, once, without the address
  // (the privacy page: bounced or complained addresses are kept hashed only)
  for (const r of suppressed) {
    await env.DB.prepare(
      `INSERT INTO notice_send (notice_id, user_id, email, brand, variant, status, error, at, updated_at) VALUES (?, ?, '', ?, ?, 'skipped', 'on the platform suppression list', ?, ?) ON CONFLICT(notice_id, user_id) DO NOTHING`
    )
      .bind(id, r.userId, r.brand.id, valuesFor(r).variant, iso(), iso())
      .run();
  }

  const readLog = async () =>
    new Map(
      (((await env.DB.prepare(`SELECT user_id, status, retry_safe, attempts, at, updated_at FROM notice_send WHERE notice_id = ?`).bind(id).all<any>()).results ?? []) as any[]).map((r) => [String(r.user_id), r])
    );
  let log = await readLog();
  const t = now();
  const fresh = (row: any) => t - Date.parse(row.at) < NOTICE_LIMITS.idempotencyMs;
  /** To send now: no row, a failed one with tries left (a 5xx only within
   *  Resend's idempotency window), or a claim a crashed call left. */
  const due = (r: Recipient) => {
    const row = log.get(r.userId);
    if (!row) return true;
    if (row.status === "failed") return Number(row.attempts) < NOTICE_LIMITS.attempts && (row.retry_safe === 1 || fresh(row));
    if (row.status === "claimed") return fresh(row) && t - Date.parse(row.updated_at) > NOTICE_LIMITS.staleClaimMs;
    return false;
  };
  const move = moveProblem(n, t);
  if (move) return { status: 400, body: { error: move } };
  // The line on the move to the BV (entity.ts): only once the sale is signed
  // (BV_FROM), and to an account that moves at least 30 days ahead (terms §16)
  if (n.body.includes("{{#if moves}}")) {
    if (bvFrom(env) === null) return { status: 409, body: { error: "BV_FROM isn't set: the sale to the BV isn't signed, so nobody can be told they move to it" } };
    if (!bvSignsUp(env, t)) return { status: 409, body: { error: `Wait until BV_FROM (${env.BV_FROM}): until then W sells, and the text says the BV does` } };
    const left = Math.floor((Date.parse(BV_ALL_FROM) - t) / 86400_000);
    if (left < 30 && recipients.some((r) => r.moves && due(r))) return { status: 409, body: { error: `Only ${left} days until ${BV_ALL_FROM}: accounts that move get 30 (terms §16). Set a later BV_ALL_FROM, in the notice and the pages too` } };
  }
  /** Not sent and not tried again by itself: a person checks Resend's log
   *  (then retryUsers). Until none are left the notice isn't done. */
  const stuck = (r: Recipient) => {
    const row = log.get(r.userId);
    if (!row || due(r)) return false;
    return row.status === "failed" || (row.status === "claimed" && !fresh(row));
  };
  const todo = recipients.filter(due);

  let sent = 0;
  let failed = 0;
  let stopped: string | null = null;
  for (const r of todo) {
    if (sent + failed >= limit) break;
    // Every 10: the breaker and the notice's own stop
    if ((sent + failed) % 10 === 0 && sent + failed > 0) {
      if (await breakerTripped(env.DB)) {
        stopped = "the email circuit breaker tripped";
        break;
      }
      const cur = await getNotice(env.DB, id);
      const why = cur ? (cur.status === "paused" ? cur.pause_reason || "paused" : stopReason(cur)) : "gone";
      if (why) {
        if (cur && cur.status !== "paused") await pauseNotice(env, id, why, now());
        stopped = `paused: ${why}`;
        break;
      }
    }
    // The day's cap and the second's slot before the claim: a claim is a
    // try, and only a real send attempt may use one
    if (!(await reserveDailyCap(env.DB, "notice_email"))) {
      stopped = "today's cap of notice emails is reached (caps.ts notice_email)";
      break;
    }
    if (!(await sendSlot(env.DB))) {
      stopped = "Resend's rate is taken by other email right now; try again in a minute";
      break;
    }
    const mail = renders.get(r.userId)!;
    // The claim: a new row, or a failed or stale one taken over (its first
    // time `at` stays: Resend's idempotency window counts from there)
    const claimed = await env.DB.prepare(
      `INSERT INTO notice_send (notice_id, user_id, email, brand, variant, status, at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 'claimed', ?6, ?6)
       ON CONFLICT(notice_id, user_id) DO UPDATE SET status = 'claimed', email = excluded.email, error = NULL, retry_safe = 0, attempts = notice_send.attempts + 1, updated_at = excluded.updated_at
         WHERE (notice_send.status = 'failed' AND notice_send.attempts < ?9 AND (notice_send.retry_safe = 1 OR notice_send.at > ?7))
            OR (notice_send.status = 'claimed' AND notice_send.updated_at < ?8 AND notice_send.at > ?7)
       RETURNING user_id`
    )
      .bind(id, r.userId, r.email, r.brand.id, mail.variant, iso(), new Date(t - NOTICE_LIMITS.idempotencyMs).toISOString(), new Date(t - NOTICE_LIMITS.staleClaimMs).toISOString(), NOTICE_LIMITS.attempts)
      .first();
    if (!claimed) continue;
    const payload = {
      from: `${r.brand.name} <${brandMail(r.brand).platformFrom}>`,
      to: [r.email],
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      reply_to: n.reply_to || DEFAULT_REPLY_TO,
      tags: [
        { name: "op_kind", value: NOTICE_KIND },
        { name: "op_notice", value: id }
      ]
    };
    const key = `notice:${id}:${r.userId}`;
    let res = await resendSend(env.RESEND_API_KEY, payload, key);
    if (!res.ok && res.status === 429) {
      const wait = res.retryAfter || 1;
      await new Promise((ok) => setTimeout(ok, wait * 1000));
      res = await resendSend(env.RESEND_API_KEY, payload, key);
    }
    if (!res.ok) {
      failed++;
      // A 4xx (not 409, an idempotency clash) means Resend didn't take it;
      // a network error or a 5xx may have been sent. Resend's rate limit
      // isn't a try of this email
      const surelyNot = res.status >= 400 && res.status < 500 && res.status !== 409;
      await env.DB.prepare(`UPDATE notice_send SET status = 'failed', error = ?, retry_safe = ?, attempts = attempts - ?, updated_at = ? WHERE notice_id = ? AND user_id = ?`)
        .bind(`${res.status}: ${res.message}`.slice(0, 300), surelyNot ? 1 : 0, res.status === 429 ? 1 : 0, iso(), id, r.userId)
        .run();
      if (res.status === 429) {
        stopped = "Resend's rate limit; try again in a minute";
        break;
      }
      continue;
    }
    sent++;
    await env.DB.batch([
      env.DB.prepare(`UPDATE notice_send SET status = 'sent', resend_id = ?, updated_at = ? WHERE notice_id = ? AND user_id = ?`).bind(res.id || null, iso(), id, r.userId),
      env.DB.prepare(`UPDATE notice SET sent = sent + 1, updated_at = ? WHERE id = ?`).bind(iso(), id)
    ]);
    if (n.terms_version) await recordNotified(env.DB, r.userId, n.terms_version, id, now());
  }
  log = await readLog();
  const remaining = recipients.filter(due).length;
  const needsCheck = recipients.filter(stuck).map((r) => r.userId);
  const done = !remaining && !needsCheck.length && !stopped;
  if (done) await env.DB.prepare(`UPDATE notice SET status = 'done', updated_at = ? WHERE id = ? AND status = 'sending'`).bind(iso(), id).run();
  return {
    status: 200,
    body: {
      id,
      sent,
      failed,
      remaining,
      ...(needsCheck.length ? { needsCheck: needsCheck.slice(0, 200), needsCheckNote: "Not sent and not tried again by itself (3 tries, or a possible send older than a day): check Resend's log, then send with retryUsers" } : {}),
      ...(stopped ? { stopped } : {}),
      done
    }
  };
}

/** Resume a paused notice: its stop counts again from now. */
export async function resumeNotice(db: D1Database, id: string, now = Date.now()): Promise<boolean> {
  const row = await db
    .prepare(`UPDATE notice SET status = 'sending', pause_reason = NULL, base_sent = sent, base_bounced = bounced, base_complained = complained, updated_at = ? WHERE id = ? AND status = 'paused' RETURNING id`)
    .bind(new Date(now).toISOString(), id)
    .first();
  return !!row;
}

// ---------- Resend's webhook (app-mail.ts handleOutboundEvent) ----------

/** The notice of an event (tags op_kind notice and op_notice), or null. */
export function noticeTag(tags: unknown): string | null {
  const map: Record<string, string> = {};
  if (Array.isArray(tags)) {
    for (const t of tags) if (t && typeof t.name === "string" && typeof t.value === "string") map[t.name] = t.value;
  } else if (tags && typeof tags === "object") {
    for (const [k, v] of Object.entries(tags)) if (typeof v === "string") map[k] = v;
  }
  return map.op_kind === NOTICE_KIND && NOTICE_ID.test(map.op_notice || "") ? map.op_notice : null;
}

/** One outbound event of a notice's email: the row's status, the
 *  notice's counts, and the stop. Hard bounces only (Permanent, not
 *  Resend's "Suppressed": that one was never sent). */
export async function noticeEvent(
  env: Pick<Env, "DB" | "ADMIN_EMAILS" | "RESEND_API_KEY">,
  noticeId: string,
  ev: { type: string; resendId: string; hardBounce: boolean; countedBounce: boolean; message?: string; at: number }
): Promise<void> {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(ev.resendId)) return;
  const at = new Date(ev.at).toISOString();
  // The row and the notice's count in one batch (a retried event finds the
  // row marked and the count taken, or neither)
  const set = async (status: string, where: string, counter?: "bounced" | "complained") => {
    const row = env.DB.prepare(`UPDATE notice_send SET status = ?, event_at = ?, error = COALESCE(?, error) WHERE notice_id = ? AND resend_id = ? AND ${where}`).bind(
      status,
      at,
      ev.message ? ev.message.slice(0, 300) : null,
      noticeId,
      ev.resendId
    );
    if (!counter) return void (await row.run());
    // The count first, while the row still says it wasn't counted
    const count = env.DB.prepare(`UPDATE notice SET ${counter} = ${counter} + 1 WHERE id = ? AND EXISTS (SELECT 1 FROM notice_send WHERE notice_id = ? AND resend_id = ? AND ${where})`).bind(noticeId, noticeId, ev.resendId);
    await env.DB.batch([count, row]);
  };
  const terminal = `status NOT IN ('bounced', 'complained')`;
  if (ev.type === "email.delivered") await set("delivered", `status = 'sent'`);
  else if (ev.type === "email.suppressed") await set("suppressed", `status IN ('sent', 'delivered')`);
  else if (ev.type === "email.failed") await set("dropped", `status IN ('sent', 'delivered')`);
  else if (ev.type === "email.complained") await set("complained", `status <> 'complained'`, "complained");
  else if (ev.type === "email.bounced" && ev.hardBounce) await set(ev.countedBounce ? "bounced" : "suppressed", terminal, ev.countedBounce ? "bounced" : undefined);
  else return;
  const n = await getNotice(env.DB, noticeId);
  const why = n && n.status === "sending" ? stopReason(n) : null;
  if (why) await pauseNotice(env, noticeId, why, ev.at);
}

// ---------- Admin (admin.ts: after the admin check and the audit line) ----------
//
//   GET  /admin/api/notices                 the notices with their counts
//   POST /admin/api/notices                 {id, subject, body, replyTo?, termsVersion?}: create or change a draft
//   POST /admin/api/notices/preview         {subject, body, replyTo?, termsVersion?, list?}: a dry run of a text, nothing stored
//   POST /admin/api/notices/<id>/dry-run    {list?, sampleUser?}: the dry run of the stored notice (its hash to confirm)
//   POST /admin/api/notices/<id>/send       {confirm, limit?, allowBrackets?, retryUsers?}: one batch (at most 50);
//        retryUsers: ids from needsCheck that a person checked weren't sent (Resend's log): tried again
//   POST /admin/api/notices/<id>/pause      {reason?}
//   POST /admin/api/notices/<id>/resume     {}
//   GET  /admin/api/notices/<id>/log        ?status=&limit= the send log
export async function handleNoticesAdmin(request: Request, env: Env, url: URL, actorLabel: string): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method;
  const body = async (): Promise<Record<string, any>> => {
    try {
      const v = JSON.parse((await request.text()) || "{}");
      return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  };
  if (path === "/admin/api/notices" && method === "GET") {
    const rows = ((await env.DB.prepare(`SELECT id, subject, terms_version, status, pause_reason, sent, bounced, complained, created_at, updated_at FROM notice ORDER BY created_at DESC LIMIT 100`).all()).results ?? []) as any[];
    const counts = ((await env.DB.prepare(`SELECT notice_id, status, COUNT(*) AS n FROM notice_send GROUP BY notice_id, status`).all()).results ?? []) as any[];
    return json({
      notices: rows.map((r) => ({ ...r, log: Object.fromEntries(counts.filter((c) => c.notice_id === r.id).map((c) => [c.status, c.n])) }))
    });
  }
  if (path === "/admin/api/notices" && method === "POST") {
    const out = await saveNotice(env, await body(), actorLabel);
    return "error" in out ? json({ error: out.error }, out.status) : json(out);
  }
  if (path === "/admin/api/notices/preview" && method === "POST") {
    const b = await body();
    const d = await draftFrom(env.DB, b);
    if ("error" in d) return json({ error: d.error }, 400);
    return json(await dryRun(env, d, { list: b.list === true }));
  }
  const m = path.match(/^\/admin\/api\/notices\/([a-z0-9-]{3,60})\/(dry-run|send|pause|resume|log)$/);
  if (!m) return null;
  const [, id, action] = m;
  if (action === "log" && method === "GET") {
    const status = url.searchParams.get("status");
    const limit = Math.min(1000, Math.max(1, Math.floor(Number(url.searchParams.get("limit")) || 200)));
    const rows = status
      ? await env.DB.prepare(`SELECT * FROM notice_send WHERE notice_id = ? AND status = ? ORDER BY at LIMIT ?`).bind(id, status, limit).all()
      : await env.DB.prepare(`SELECT * FROM notice_send WHERE notice_id = ? ORDER BY at LIMIT ?`).bind(id, limit).all();
    return json({ id, rows: rows.results ?? [] });
  }
  if (method !== "POST") return null;
  const n = await getNotice(env.DB, id);
  if (!n) return json({ error: "No such notice" }, 404);
  if (action === "dry-run") {
    const b = await body();
    return json(await dryRun(env, n, { list: b.list === true, sampleUser: typeof b.sampleUser === "string" ? b.sampleUser : undefined }));
  }
  if (action === "send") {
    const b = await body();
    const out = await sendNotice(env, id, { confirm: b.confirm, limit: b.limit, allowBrackets: b.allowBrackets, retryUsers: b.retryUsers });
    return json(out.body, out.status);
  }
  if (action === "pause") {
    const b = await body();
    const ok = await env.DB.prepare(`UPDATE notice SET status = 'paused', pause_reason = ?, updated_at = ? WHERE id = ? AND status <> 'paused' RETURNING id`)
      .bind(`by the admin${typeof b.reason === "string" && b.reason.trim() ? `: ${b.reason.trim().slice(0, 200)}` : ""}`, new Date().toISOString(), id)
      .first();
    return json({ ok: !!ok });
  }
  if (action === "resume") return json({ ok: await resumeNotice(env.DB, id) });
  return null;
}
