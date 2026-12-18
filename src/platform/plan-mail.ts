// The interview's plan by email (Jan, 18 Dec 2026). At the end of the
// interview (/start.md) the founder's AI drafts an email with the one-line
// summary and the 7-day plan, to plan+<code>@<site> (the code is in the
// founder's first message, first-run.ts interviewMessage) or plan@<site>.
// The founder sends it from their own mail app (or their AI sends it with
// their own mail connector, after asking). Here it is kept like a pasted
// plan (first_plan, source 'email'), and they get one short email back
// with the connect page.
//
// Which account: the code in the address (plan_mail_code, migration 0177)
// wins; else the From address, only when it is an account's verified
// address and the mail really comes from it (isFromOwner: DMARC pass).
// A code only lets a mail save a plan for that account, nothing else; the
// answer goes to the account's own address, never to the sender. Not from
// their own proven address (only the code): kept as 'email-unverified',
// never over a plan they already have, and their AI is told so (whoami).
//
// Never answered: bounces, auto-replies, mailing lists, our own addresses.
// Limits a day: PER_ACCOUNT mails per account, ALL_A_DAY in all; an unknown
// sender (whose mail passed DMARC) hears "sign in first" once a day.
import { ALL_BRANDS, type Brand } from "./brand";
import { reserveDailyLimit } from "./caps";
import { isAutomatedEmail } from "./cards";
import { WELCOME_REPLY_TO } from "./connect-welcome";
import { addFirstPlan, checkPlan, CONNECT_PATH, PLAN_MAX, SUMMARY_MAX } from "./first-run";
import { addLinkFor } from "./connect-reminder";
import { SIGN_IN_PATH } from "./sign-in";
import { mailBody } from "./ideas/mime";
import { recordFunnel } from "./paywall";
import { DEFAULT_LANG, fill, isLang, langTag, stringsOf, type Lang } from "./strings";
import { wordsFor, type Look } from "./email-layout";
import type { Env } from "./types";
import { fromCloudflare, isFromOwner, strictFromAddress, type InboundMail } from "../capabilities/email/inbound-mail";
import { sendPlatformEmail } from "../capabilities/email/mail";

export const PLAN_LOCAL = "plan";
const PER_ACCOUNT = 10;
const ALL_A_DAY = 500;
const UNKNOWN_A_DAY = 100;
/** a-z and 2-9 without the look-alikes (i l o 0 1) */
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const CODE_LENGTH = 8;

/** plan@<site>, or plan+<code>@<site> */
export const planAddress = (brand: Brand, code?: string | null): string => `${PLAN_LOCAL}${code ? `+${code}` : ""}@${brand.siteDomain}`;

/** The brand and the code (or null) of an address of ours for plans; null: not one */
export function planAddressOf(to: string): { brand: Brand; code: string | null } | null {
  const m = String(to || "")
    .trim()
    .toLowerCase()
    .match(/^plan(?:\+([a-z0-9]{1,32}))?@([a-z0-9.-]+)$/);
  const brand = m ? ALL_BRANDS.find((b) => b.siteDomain === m[2]) : undefined;
  return m && brand ? { brand, code: m[1] ?? null } : null;
}

const newCode = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
};

/** The account's code (made the first time), with the language it last
 *  opened the interview in. null: not to be had now (the message goes
 *  without it; plan@ still works from their own address) */
export async function planCodeFor(db: D1Database, userId: string, lang: Lang): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    try {
      const row = await db
        .prepare(`INSERT INTO plan_mail_code (user_id, code, lang, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(user_id) DO UPDATE SET lang = excluded.lang RETURNING code`)
        .bind(userId, newCode(), lang, new Date().toISOString())
        .first<{ code: string }>();
      if (row?.code) return row.code;
    } catch (e) {
      // (a code someone has already: once more with another)
      if (!/UNIQUE/i.test(String(e))) {
        console.error("plan code not made", String(e).slice(0, 120));
        return null;
      }
    }
  }
  return null;
}

// ---------- Reading the plan ----------

const SUMMARY_WORD = /^(summary|samenvatting|zusammenfassung|résumé|resume|resumen|resumo)/i;
const QUOTE = /^(>|-- ?$|_{5,}|-{2,}\s*(original|forwarded|oorspronkelijk|ursprüngliche|message d'origine|mensaje original|mensagem original))/i;
const WROTE = /(wrote|schreef|schrieb|a écrit|escribió|escreveu)\s*:\s*$/i;
/** A mail app's own last line ("Sent from my iPhone"): the end of what they wrote */
const SENT_FROM =
  /^(sent from my|sent with|sent from mail for|get outlook for|download outlook|verzonden (vanaf|met|vanuit|via) mijn|verstuurd (vanaf|met|vanuit|via) mijn|gesendet (von|mit|vom|aus) mein|envoyé (de|depuis|avec) mon|enviado (desde|con|de) mi|enviado (do|de|pelo) meu)/i;
/** A line is read up to this many characters (each pattern is one pass over it) */
const LINE_READ = 2500;

/** "Summary: text", "**Samenvatting:** text" or "## Summary" on its own:
 *  the text after it ("" for a heading); null: not a summary line. Linear */
function summaryLine(line: string): string | null {
  const l = line.slice(0, LINE_READ).replace(/^[#*_\s]+/, "");
  const m = SUMMARY_WORD.exec(l);
  if (!m) return null;
  const rest = l.slice(m[0].length).replace(/^[*_\s]+/, "");
  if (!rest) return "";
  return rest[0] === ":" ? rest.slice(1).replace(/^[*_\s]+/, "").trim() : null;
}

/** The summary and the plan in a mail's text: a "Summary:" part when there
 *  is one, else the first paragraph; the plan is the rest. Up to the quoted
 *  mail or a signature. Empty strings when there is too little */
export function planFromText(text: string, subject = ""): { summary: string; plan: string } {
  const all = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const end = all.findIndex((l) => {
    const t = l.slice(0, LINE_READ).trim();
    return QUOTE.test(t) || WROTE.test(t) || SENT_FROM.test(t);
  });
  const lines = (end < 0 ? all : all.slice(0, end)).map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  // (the first summary line only: a later one stays in the plan)
  const at = lines.findIndex((l) => summaryLine(l) !== null);
  let summary: string[] = [];
  let plan: string[] = [];
  if (at >= 0) {
    const first = summaryLine(lines[at]) ?? "";
    // (a heading on its own line: the paragraph under it)
    let from = at + 1;
    if (!first) while (from < lines.length && !lines[from].trim()) from++;
    let stop = lines.findIndex((l, i) => i >= from && !l.trim());
    if (stop < 0) stop = lines.length;
    summary = [first, ...lines.slice(from, stop)];
    plan = [...lines.slice(0, at), ...lines.slice(stop)];
  } else {
    const start = lines.findIndex((l) => l.trim());
    let stop = start < 0 ? -1 : lines.findIndex((l, i) => i > start && !l.trim());
    if (start >= 0 && stop < 0) {
      // One paragraph: its first line, else the subject, is the summary
      summary = [lines[start]];
      plan = lines.slice(start + 1);
      if (!plan.some((l) => l.trim()) && subject.trim()) {
        summary = [subject];
        plan = lines.slice(start);
      }
    } else if (start >= 0) {
      summary = lines.slice(start, stop);
      plan = lines.slice(stop);
    }
  }
  const tidy = (ls: string[]) => ls.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { summary: tidy(summary), plan: tidy(plan) };
}

// ---------- The mail ----------

export type PlanMail = "saved" | "kept" | "unread" | "signIn" | "dropped" | "limited";
/** Larger mail isn't read */
const RAW_MAX = 1_000_000;

/** The account this mail really comes from (its verified address, DMARC pass), or null */
async function senderOf(db: D1Database, mail: InboundMail): Promise<string | null> {
  const from = strictFromAddress(mail.fromHeaders[0]);
  if (!from) return null;
  const u = await db.prepare(`SELECT id, email FROM "user" WHERE lower(email) = ? AND emailVerified = 1`).bind(from).first<{ id: string; email: string }>();
  return u && isFromOwner(mail, u.email) ? u.id : null;
}

const hashOf = async (v: string): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v))), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 24);

/** Our own addresses: never answered (no loops between us) */
const own = () => [...ALL_BRANDS.flatMap((b) => [planAddress(b), `jan@${b.mailDomain}`, `ideas@${b.siteDomain}`]), WELCOME_REPLY_TO];

/** Mail to plan@ or plan+<code>@ a brand's site (worker.ts email()) */
export async function handlePlanMail(message: ForwardableEmailMessage, env: Env): Promise<PlanMail> {
  const to = planAddressOf(message.to);
  if (!to) return "dropped";
  const { brand } = to;
  if (typeof message.rawSize === "number" && message.rawSize > RAW_MAX) return "dropped";
  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  if (raw.length > RAW_MAX) return "dropped";
  const mail = await fromCloudflare({ from: message.from, to: message.to, headers: message.headers, raw: new Response(raw).body } as ForwardableEmailMessage);
  if (isAutomatedEmail(message.headers, message.from, own(), mail.subject)) return "dropped";
  const day = new Date().toISOString().slice(0, 10);

  const byCode = to.code
    ? await env.DB.prepare(`SELECT user_id FROM plan_mail_code WHERE code = ?`).bind(to.code).first<{ user_id: string }>().catch(() => null)
    : null;
  const userId = byCode?.user_id ?? (await senderOf(env.DB, mail).catch(() => null));

  if (!userId) {
    // Someone without an account here (or another address): "sign in first", once a day, only to an address that really sent it
    const from = strictFromAddress(mail.fromHeaders[0]);
    if (!from || !isFromOwner(mail, from)) return "dropped";
    const who = await hashOf(from);
    if (!(await reserveDailyLimit(env.DB, `plan_mail_unknown:${who}`, 1)) || !(await reserveDailyLimit(env.DB, "plan_mail_unknown", UNKNOWN_A_DAY))) return "limited";
    await answer(env, brand, DEFAULT_LANG, from, "signIn", `plan-mail-signin:${who}:${day}`);
    return "signIn";
  }

  // Only an account whose address is verified is written to or answered (as owner-mail)
  const u = await env.DB.prepare(`SELECT u.email, u.emailVerified AS verified, c.lang FROM "user" u LEFT JOIN plan_mail_code c ON c.user_id = u.id WHERE u.id = ?`)
    .bind(userId)
    .first<{ email: string; verified: number | null; lang: string | null }>();
  if (!u?.email || !u.verified) return "dropped";
  // (the limits count only mail for a real account: junk can't use them up)
  if (!(await reserveDailyLimit(env.DB, `plan_mail:${userId}`, PER_ACCOUNT)) || !(await reserveDailyLimit(env.DB, "plan_mail", ALL_A_DAY))) return "limited";
  const lang: Lang = isLang(u.lang) ? u.lang : DEFAULT_LANG;
  // Their own address, proven: else only the code said whose it is
  const fromThem = isFromOwner(mail, u.email.toLowerCase());
  // All of it (mailText cuts lines at 600 characters); far more than a plan may be is too long anyway
  const read = mailBody(raw)?.text.slice(0, 4 * (SUMMARY_MAX + PLAN_MAX)) ?? null;
  const found = planFromText(read ?? "", mail.subject.slice(0, 300));
  const got = checkPlan(found.summary, found.plan);
  const key = `${userId}:${day}:${await hashOf(`${mail.subject}\n${read ?? ""}`)}`;
  const saved = got.error ? "failed" : await addFirstPlan(env.DB, userId, got.summary, got.plan, fromThem ? "email" : "email-unverified");
  if (saved === "failed") {
    await answer(env, brand, lang, u.email, "notSaved", `plan-mail-unread:${key}`, await addLinkFor(env, userId, brand));
    return "unread";
  }
  if (saved === "kept") {
    await answer(env, brand, lang, u.email, "kept", `plan-mail-kept:${key}`, await addLinkFor(env, userId, brand));
    return "kept";
  }
  await recordFunnel(env.DB, userId, "first_plan", { feature: "email" });
  await answer(env, brand, lang, u.email, "saved", `plan-mail-saved:${key}`, await addLinkFor(env, userId, brand));
  return "saved";
}

type Answer = "saved" | "kept" | "notSaved" | "signIn";

/** The one short email back, marked as automatic (no auto-reply comes back); never throws */
async function answer(env: Env, brand: Brand, lang: Lang, to: string, kind: Answer, idempotencyKey: string, addLink?: string): Promise<void> {
  const mail = planMailAnswer(brand, lang, kind, addLink);
  await sendPlatformEmail(
    env.RESEND_API_KEY,
    { to, ...mail, brand, from: `jan@${brand.mailDomain}`, fromName: "Jan", replyTo: WELCOME_REPLY_TO, headers: { "Auto-Submitted": "auto-replied" }, textIsData: true },
    idempotencyKey
  ).catch((e) => {
    console.error("plan mail answer not sent", String(e).slice(0, 120));
    return false;
  });
}

/** The answer, in their language: a short plain letter from Jan, like his
 *  welcome (waitlist.ts janWelcome), with one link */
export function planMailAnswer(brand: Brand, lang: Lang, kind: Answer, addLink?: string): { subject: string; text: string; personal: true; look: Look } {
  const t = stringsOf(lang).interview;
  const site = `https://${brand.siteDomain}`;
  // Their own AI's connect page (connect-reminder.ts addLinkFor), else the choice
  const add = addLink ?? `${site}${CONNECT_PATH}`;
  const [subject, body, url] =
    kind === "saved"
      ? [t.mailSavedSubject, t.mailSaved, add]
      : kind === "kept"
        ? [t.mailKeptSubject, t.mailKept, add]
        : kind === "notSaved"
          ? [t.mailNotSavedSubject, t.mailNotSaved, add]
          : [t.mailSignInSubject, t.mailSignIn, `${site}${SIGN_IN_PATH}`];
  return {
    subject,
    personal: true,
    text: `${fill(body, { brand: brand.name, link: url })}\n\nJan\n`,
    look: { lang: langTag(lang), links: [{ url, words: wordsFor(fill(body, { brand: brand.name }), "{link}") }] }
  };
}
