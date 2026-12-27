// Mail to ideas@ a brand's site (worker.ts email()): what a founder answers
// to their daily ideas. Kept for the next dailyIdeas only when it really
// comes from an account's own address (isFromOwner: one From, the same
// envelope sender, DMARC pass), short and without the quoted email; it says
// which ideas they want and is never an instruction. "stop" stops the
// emails (stop-words.ts), with one short email to confirm it. Any other mail goes on to the admins, at most 50 a day
// (mail-limit.ts), and is refused only when it could reach nobody; bounces and
// auto-replies are dropped.
import { ALL_BRANDS, brandOf } from "../brand";
import { reserveDailyCap, reserveDailyLimit } from "../caps";
import { footerStart, wordsFor } from "../email-layout";
import { isAutomatedEmail } from "../cards";
import { alertOwner } from "../owner-alert";
import { fill, isLang, LANG_CODES, langTag, stringsOf } from "../strings";
import { adminEmails, escapeHtml, type Env } from "../types";
import { fromCloudflare, isFromOwner, strictFromAddress, type InboundMail } from "../../capabilities/email/inbound-mail";
import { sendPlatformEmail } from "../../capabilities/email/mail";
import { saysForward, splitQuoted } from "../../capabilities/email/quoted-mail";
import { ideasAddress } from "./email";
import { stopIdeas } from "./ideas";
import { IDEA_PATH, IDEAS_STOP_PATH } from "./links";
import { mayForward } from "./mail-limit";
import { mailText, short } from "./mime";
import { isStop, plain } from "./stop-words";

const REPLY_MAX = 600;
const PER_DAY = 5;

export const isIdeasAddress = (to: string): boolean => ALL_BRANDS.some((b) => ideasAddress(b) === String(to || "").trim().toLowerCase());

// ---------- The new text ----------

/** The end of our own email, in each language: the quote goes on to there, also without a mark */
const FOOTERS = LANG_CODES.map((l) => plain(stringsOf(l).ideas.footer.replace("{stop}", stringsOf(l).ideas.stop)));
const WROTE = /(wrote|schreef|schrieb|a écrit|escribió|escreveu)\s*:$/i;
const FROM_US = new RegExp(`^(from|van|von|de)\\s*:\\s*"?(${ALL_BRANDS.map((b) => b.name).join("|")})\\b`, "i");
/** Is our email's sender who a header names: by the address, by the name only without one */
const fromUs = (from: string): boolean => {
  const address = [...from.matchAll(/[^\s<>[\]():;,"]+@[^\s<>[\]():;,"]+/g)].at(-1)?.[0].toLowerCase();
  return address ? ALL_BRANDS.some((b) => ideasAddress(b) === address) : FROM_US.test(`from: ${from}`);
};
const stopLink = (line: string) => ALL_BRANDS.some((b) => line.includes(`${b.siteDomain}${IDEAS_STOP_PATH}`));
/** A line of the quoted email, or the one above it */
const quoted = (line: string): boolean =>
  line.startsWith(">") ||
  WROTE.test(line) ||
  FROM_US.test(line) ||
  stopLink(line) ||
  ALL_BRANDS.some((b) => line.toLowerCase().includes(ideasAddress(b)) || line.includes(`${b.siteDomain}${IDEA_PATH}`)) ||
  FOOTERS.some((f) => plain(line).startsWith(f.slice(0, 24)));
const signature = (line: string) => /^(-{2,}|_{5,})/.test(line);

/** The line our footer ends on, also when the mail app broke it in several; -1: not there */
function footerEnd(lines: string[]): number {
  let all = " ";
  const ends = lines.map((l) => (all += plain(l) ? plain(l) + " " : "").length);
  const end = Math.max(...FOOTERS.map((f) => all.lastIndexOf(` ${f} `) + (all.includes(` ${f} `) ? f.length + 2 : 0)));
  return end < 0 ? -1 : ends.findIndex((n) => n >= end);
}

/** Under our footer in the HTML part: the layout's own line, up to the
 *  site's name, also when the mail app broke it in several. Its last line,
 *  else `end` */
function layoutEnd(lines: string[], end: number): number {
  const at = lines.findIndex((l, i) => i > end && l !== "");
  const brand = at < 0 ? undefined : ALL_BRANDS.find((b) => lines[at].startsWith(footerStart(b)));
  const site = brand ? lines.slice(at, at + 4).findIndex((l) => l.includes(brand.siteDomain)) : -1;
  return site < 0 ? end : at + site;
}

/** What is new in a reply: above the quoted email (the line that names our
 *  address, in any language, or the first quoted one) or a signature, and
 *  below it, when it is sure where the quote ends: after the last marked
 *  line, or our footer */
export function newParts(body: string, forward = false): { above: string; below: string } {
  // Someone else's email in it: nothing from its header on is the founder's, and nothing at all when where it starts isn't certain
  const mail = splitQuoted(body, forward, true);
  const other = (mail.by === "header" || mail.by === "doubt") && !fromUs(mail.from);
  if (!mail.own && (forward || (other && mail.by === "doubt" && mail.from))) return { above: "", below: "" };
  const lines = short(other && mail.by === "header" ? mail.own : String(body || "")).split("\n").map((l) => l.trim());
  const found = lines.findIndex((l) => quoted(l) || signature(l));
  const start = found < 0 ? lines.length : found;
  const above = lines.slice(0, start);
  // ("On Sat, 13 Dec 2026 at 08:00, Firmkit" over "<ideas@…> wrote:": one line in two)
  if (found >= 0 && quoted(lines[start]) && /\d{4}.*\d{1,2}[:.h]\d{2}/.test(above[above.length - 1] || "")) above.pop();
  const rest = lines.slice(start);
  const footer = footerEnd(rest);
  const last = Math.max(footer, rest.reduce((n, l, i) => (quoted(l) ? i : n), -1));
  const sure = last >= 0 && (last === footer || rest[last].startsWith(">") || stopLink(rest[last]));
  const below = sure ? rest.slice(layoutEnd(rest, last) + 1) : [];
  const sign = below.findIndex(signature);
  return { above: tidied(above), below: tidied(sign < 0 ? below : below.slice(0, sign)) };
}
const tidied = (lines: string[]): string =>
  lines
    .join("\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .replace(/[\p{Cf}\p{Co}]|(?!\n)\p{Cc}/gu, "")
    .trim()
    .replace(/^[.>\s]+$/, "");
export function newText(body: string, forward = false): string {
  const { above, below } = newParts(body, forward);
  return [above, below].filter(Boolean).join("\n").slice(0, REPLY_MAX);
}

/** The account this mail really comes from, or null */
async function senderOf(db: D1Database, mail: InboundMail): Promise<string | null> {
  const from = strictFromAddress(mail.fromHeaders[0]);
  if (!from) return null;
  const u = await db.prepare(`SELECT id, email FROM "user" WHERE lower(email) = ? AND emailVerified = 1`).bind(from).first<{ id: string; email: string }>();
  return u && isFromOwner(mail, u.email) ? u.id : null;
}

export type IdeasMail = "kept" | "stopped" | "dropped" | "forwarded" | "counted" | "refused";

export async function handleIdeasMail(message: ForwardableEmailMessage, env: Env, now = Date.now()): Promise<IdeasMail> {
  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const mail = await fromCloudflare({ from: message.from, to: message.to, headers: message.headers, raw: new Response(raw).body } as ForwardableEmailMessage);
  const read = mailText(raw);
  // (not to be read: the admins get it as it came)
  mail.text = read ?? "";
  mail.subject = mail.subject.slice(0, 300);
  // A bounce or an auto-reply is dropped; a newsletter or a no-reply address isn't a founder, and goes on
  const automated = isAutomatedEmail(message.headers, message.from, ALL_BRANDS.map(ideasAddress), mail.subject);
  if (automated && !message.headers.get("list-unsubscribe") && !message.headers.get("list-id") && !/no[-_.]?reply/i.test(mail.from)) return "dropped";
  const userId = automated ? null : await senderOf(env.DB, mail).catch(() => null);
  // An email of their own with only a subject. The subject of an answer is the AI's, not theirs
  const forward = saysForward(mail.subject);
  const answers = forward || !!(mail.references || message.headers.get("in-reply-to")) || /^\s*\p{L}{2,4}\s*:/u.test(mail.subject);
  const own = read === null || answers ? "" : mail.subject;
  const text = newText(mail.text, forward) || (isStop(own) ? own : "");
  const { above, below } = newParts(mail.text, forward);
  const stop = !!userId && [above || below ? "" : own, above, below].some((t) => t && isStop(t));
  let turnedOff = false;
  // Not stored: a person reads it (below)
  let stored = true;
  if (stop) {
    try {
      turnedOff = await stopIdeas(env.DB, userId!, now);
    } catch (e) {
      console.error("ideas stop not kept", String(e).slice(0, 160));
      stored = false;
    }
  }
  if (userId && text && stored) {
    const at = new Date(now).toISOString();
    // At most PER_DAY a day: more is a loop, or a conversation for a person
    const kept = await env.DB.prepare(`INSERT INTO ideas_reply (user_id, at, text) SELECT ?1, ?2, ?3 WHERE (SELECT COUNT(*) FROM ideas_reply WHERE user_id = ?1 AND at >= ?4) < ${PER_DAY} RETURNING id`)
      .bind(userId, at, text, at.slice(0, 10))
      .first()
      .catch((e) => (console.error("ideas answer not kept", String(e).slice(0, 160)), null));
    if (stop) {
      if (turnedOff) await confirmOff(env, userId).catch((e) => console.error("ideas off not confirmed", String(e).slice(0, 160)));
      return "stopped";
    }
    if (kept) return "kept";
  }
  if (!(await mayForward(env.DB))) return "counted";
  if (await toAdmins(message, env, mail)) return "forwarded";
  // Nobody here got it: the sender hears that, the one time this address refuses mail
  message.setReject("This message could not be delivered right now. Please try again later.");
  return "refused";
}

/** One short email after an answer that turned them off, at most one a day: they see it
 *  when it wasn't what they meant, and how to undo it. Never to an
 *  auto-reply: those are nobody's answer (above) */
async function confirmOff(env: Env, userId: string): Promise<void> {
  const u = await env.DB.prepare(`SELECT u.email, u.brand, s.lang FROM "user" u LEFT JOIN ideas_state s ON s.user_id = u.id WHERE u.id = ?`).bind(userId).first<{ email: string; brand: string | null; lang: string | null }>();
  if (!u?.email || !(await reserveDailyLimit(env.DB, `ideas_off:${userId}`, 1)) || !(await reserveDailyCap(env.DB, "ideas_email"))) return;
  const brand = brandOf(u.brand);
  const lang = isLang(u.lang) ? u.lang : "en";
  const s = stringsOf(lang).ideas;
  await sendPlatformEmail(env.RESEND_API_KEY, { to: u.email, subject: s.off, text: `${s.off}. ${fill(s.backOn, { url: `https://${brand.siteDomain}/dashboard` })}`, look: { links: [{ url: `https://${brand.siteDomain}/dashboard`, button: wordsFor(s.backOn, "{url}") }], lang: langTag(lang) }, brand, textIsData: true });
}

/** On to the first admin whose address takes forwarded mail, else its text by email */
async function toAdmins(message: ForwardableEmailMessage, env: Env, mail: InboundMail): Promise<boolean> {
  for (const to of adminEmails(env)) {
    try {
      await message.forward(to);
      return true;
    } catch (e) {
      console.log("ideas mail not forwarded", String(e).slice(0, 120));
    }
  }
  return alertOwner(env, null, `Mail to ideas@: ${mail.subject}`.slice(0, 150), `<p>From ${escapeHtml(mail.from)}</p><pre style="white-space:pre-wrap">${escapeHtml(mail.text.slice(0, 8000))}</pre>`).catch(() => false);
}
