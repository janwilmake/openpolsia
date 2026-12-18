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
// answer goes to the account's own address, never to the sender.
//
// Never answered: bounces, auto-replies, mailing lists, our own addresses.
// Limits a day: PER_ACCOUNT mails per account, ALL_A_DAY in all; an unknown
// sender (whose mail passed DMARC) hears "sign in first" once a day.
import { ALL_BRANDS, type Brand } from "./brand";
import { reserveDailyLimit } from "./caps";
import { isAutomatedEmail } from "./cards";
import { WELCOME_REPLY_TO } from "./connect-welcome";
import { checkPlan, CONNECT_PATH, FIRST_PLAN_PATH, PLAN_MAX, saveFirstPlan, SUMMARY_MAX } from "./first-run";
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

const SUMMARY = /^(summary|samenvatting|zusammenfassung|résumé|resume|resumen|resumo)\s*[*_]*\s*:\s*[*_]*\s*|^(summary|samenvatting|zusammenfassung|résumé|resume|resumen|resumo)\s*$/i;
const QUOTE = /^(>|-- ?$|_{5,}|-{2,}\s*(original|forwarded|oorspronkelijk|ursprüngliche|message d'origine|mensaje original|mensagem original))/i;
const WROTE = /(wrote|schreef|schrieb|a écrit|escribió|escreveu)\s*:\s*$/i;
const label = (line: string) => line.replace(/^[#*_\s]+/, "").replace(/[*_]+(?=\s*:?\s*$)/, "").trim();

/** The summary and the plan in a mail's text: a "Summary:" part when there
 *  is one, else the first paragraph; the plan is the rest. Up to the quoted
 *  mail or a signature. Empty strings when there is too little */
export function planFromText(text: string, subject = ""): { summary: string; plan: string } {
  const all = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const end = all.findIndex((l) => QUOTE.test(l.trim()) || WROTE.test(l.trim()));
  const lines = (end < 0 ? all : all.slice(0, end)).map((l) => l.replace(/\s+$/, ""));
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const at = lines.findIndex((l) => SUMMARY.test(label(l)));
  let summary: string[] = [];
  let plan: string[] = [];
  if (at >= 0) {
    const first = label(lines[at]).replace(SUMMARY, "");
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

export type PlanMail = "saved" | "unread" | "signIn" | "dropped" | "limited";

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

/** Mail to plan@ or plan+<code>@ a brand's site (worker.ts email()) */
export async function handlePlanMail(message: ForwardableEmailMessage, env: Env): Promise<PlanMail> {
  const to = planAddressOf(message.to);
  if (!to) return "dropped";
  const { brand } = to;
  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const mail = await fromCloudflare({ from: message.from, to: message.to, headers: message.headers, raw: new Response(raw).body } as ForwardableEmailMessage);
  if (isAutomatedEmail(message.headers, message.from, ALL_BRANDS.map((b) => planAddress(b)), mail.subject)) return "dropped";
  if (!(await reserveDailyLimit(env.DB, "plan_mail", ALL_A_DAY))) return "limited";

  const byCode = to.code
    ? await env.DB.prepare(`SELECT user_id FROM plan_mail_code WHERE code = ?`).bind(to.code).first<{ user_id: string }>().catch(() => null)
    : null;
  const userId = byCode?.user_id ?? (await senderOf(env.DB, mail).catch(() => null));

  if (!userId) {
    // Someone without an account here (or another address): "sign in first", once a day, only to an address that really sent it
    const from = strictFromAddress(mail.fromHeaders[0]);
    if (!from || !isFromOwner(mail, from)) return "dropped";
    if (!(await reserveDailyLimit(env.DB, `plan_mail_unknown:${await hashOf(from)}`, 1)) || !(await reserveDailyLimit(env.DB, "plan_mail_unknown", UNKNOWN_A_DAY))) return "limited";
    await answer(env, brand, DEFAULT_LANG, from, "signIn", "plan-mail-signin");
    return "signIn";
  }

  if (!(await reserveDailyLimit(env.DB, `plan_mail:${userId}`, PER_ACCOUNT))) return "limited";
  const u = await env.DB.prepare(`SELECT u.email, c.lang FROM "user" u LEFT JOIN plan_mail_code c ON c.user_id = u.id WHERE u.id = ?`).bind(userId).first<{ email: string; lang: string | null }>();
  if (!u?.email) return "dropped";
  const lang: Lang = isLang(u.lang) ? u.lang : DEFAULT_LANG;
  // All of it (mailText cuts lines at 600 characters); far more than a plan may be is too long anyway
  const read = mailBody(raw)?.text.slice(0, 4 * (SUMMARY_MAX + PLAN_MAX)) ?? null;
  const found = planFromText(read ?? "", mail.subject.slice(0, 300));
  const got = checkPlan(found.summary, found.plan);
  const key = `${userId}:${await hashOf(`${mail.subject}\n${read ?? ""}`)}`;
  if (got.error || !(await saveFirstPlan(env.DB, userId, got.summary, got.plan, "email"))) {
    await answer(env, brand, lang, u.email, "notSaved", `plan-mail-unread:${key}`);
    return "unread";
  }
  await recordFunnel(env.DB, userId, "first_plan", { feature: "email" });
  await answer(env, brand, lang, u.email, "saved", `plan-mail-saved:${key}`);
  return "saved";
}

/** The one short email back; never throws */
async function answer(env: Env, brand: Brand, lang: Lang, to: string, kind: "saved" | "notSaved" | "signIn", idempotencyKey: string): Promise<void> {
  const mail = planMailAnswer(brand, lang, kind);
  await sendPlatformEmail(env.RESEND_API_KEY, { to, ...mail, brand, from: `jan@${brand.mailDomain}`, fromName: "Jan", replyTo: WELCOME_REPLY_TO, textIsData: true }, idempotencyKey).catch((e) => {
    console.error("plan mail answer not sent", String(e).slice(0, 120));
    return false;
  });
}

/** The answer, in their language: a short plain letter from Jan, like his
 *  welcome (waitlist.ts janWelcome), with one link */
export function planMailAnswer(brand: Brand, lang: Lang, kind: "saved" | "notSaved" | "signIn"): { subject: string; text: string; personal: true; look: Look } {
  const t = stringsOf(lang).interview;
  const site = `https://${brand.siteDomain}`;
  const [subject, body, url] =
    kind === "saved"
      ? [t.mailSavedSubject, t.mailSaved, `${site}${CONNECT_PATH}`]
      : kind === "notSaved"
        ? [t.mailNotSavedSubject, t.mailNotSaved, `${site}${FIRST_PLAN_PATH}`]
        : [t.mailSignInSubject, t.mailSignIn, `${site}${FIRST_PLAN_PATH}`];
  return {
    subject,
    personal: true,
    text: `${fill(body, { brand: brand.name, link: url })}\n\nJan\n`,
    look: { lang: langTag(lang), links: [{ url, words: wordsFor(fill(body, { brand: brand.name }), "{link}") }] }
  };
}
