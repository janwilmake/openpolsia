// The owner answers a forwarded email (owner-mail.ts) from their own
// mailbox, as they would any email: the forward's Reply-To is
// <slug>+re-<code><proof>@ the brand's company mail domain, so the answer
// comes back here (worker.ts email()). It goes on to who wrote, from the
// company's address, in their thread (Re: their subject, In-Reply-To their
// Message-ID), as a reply the company sent (sendCompanyEmail: its daily
// limit, its DPA check, no mail to someone who said no).
//
// Only when it is certainly the owner: the From and envelope are the
// owner's confirmed sign-in address and DMARC passed for it (isFromOwner),
// and the address it was sent to carries the proof that this forward, of
// this email of this company, said so (replyAddress: an HMAC, so nobody
// makes one up for another email). Otherwise nothing is sent, and the owner
// gets one short email that says why and how to answer (follow up with
// their AI), at most TOLD_PER_DAY a company and day. An auto-reply (an
// out-of-office to our forward) is dropped without a word.
//
// Only the owner's own words go out: the text above the quoted email (the
// first ">" line, "... wrote:", a header block "From:", our forward's own
// first line), so the forward and the customer's text are never sent back.
// The reply itself is not kept in the inbox as the founder's mail (it quotes
// a stranger's text, and mail from the founder is trusted): the sent answer
// is (sendCompanyEmail), and the customer's email no longer waits for one.
import { brandOf } from "../../platform/brand";
import { reserveDailyLimit } from "../../platform/caps";
import { oneLine } from "../../platform/ideas/email";
import type { Company, Env } from "../../platform/types";
import { isAutomatedEmail } from "../../platform/cards";
import { isFromOwner, ownAddresses, type InboundMail } from "./inbound-mail";
import { addressIn, replyFromFor, sendCompanyEmail, sendPlatformEmail, type MailSender } from "./mail";
import { followUrl, isReplyProof } from "./owner-mail";

/** Emails to the owner a company and day about a reply that wasn't sent */
export const TOLD_PER_DAY = 5;
const TEXT_MAX = 20_000;

const WROTE = /\b(wrote|schreef|schrieb|a écrit|escribió|escreveu|ha scritto)\b.{0,200}:\s*$/i;
const HEADER = /^(from|van|von|de|da)\s*:/i;
const DIVIDER = /^(-{2,}\s*(original message|oorspronkelijk bericht|ursprüngliche nachricht|message d'origine|mensaje original|mensagem original|forwarded message)|_{5,})/i;
const OUR_FORWARD = /^You received an email in /;

/** The owner's own words in a reply: what is above the quoted email */
export function ownWords(body: string): string {
  const lines = String(body || "").replace(/\r\n?/g, "\n").split("\n");
  let end = lines.findIndex((l) => {
    const t = l.trim();
    return t.startsWith(">") || WROTE.test(t) || HEADER.test(t) || DIVIDER.test(t) || OUR_FORWARD.test(t);
  });
  if (end < 0) end = lines.length;
  // ("On Tue, 16 Dec 2026 at 14:00, Acme via Firmkit" over "<acme+re-…> wrote:": one line in two)
  else if (end > 0 && WROTE.test(lines[end].trim()) && !/\d{4}/.test(lines[end]) && /\d{4}/.test(lines[end - 1])) end--;
  return lines
    .slice(0, end)
    .join("\n")
    .replace(/[\p{Cf}\p{Co}]|(?![\n\t])\p{Cc}/gu, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, TEXT_MAX);
}

// ---------- In the company's object ----------

export type OwnerReplyOutcome = { sent: true } | { why: string };

/** Send the owner's words to who wrote the email the proof names (the
 *  company's object, company-do.ts ownerReply) */
export async function ownerReplyInDo(sender: MailSender, secret: string, reply: { code: string; proof: string; text: string }): Promise<OwnerReplyOutcome> {
  if (!/^[0-9a-f]{8}$/.test(reply.code) || !sender.companyId || !secret) return { why: "gone" };
  const rows = [...sender.sql.exec("SELECT id, subject, from_addr, reply_to, to_addr, origin, copy_of, message_id FROM email WHERE id LIKE ? LIMIT 5", `${reply.code}-%`)] as {
    id: string;
    subject: string;
    from_addr: string;
    reply_to: string | null;
    to_addr: string;
    origin: string | null;
    copy_of: string | null;
    message_id: string | null;
  }[];
  let email: (typeof rows)[number] | undefined;
  for (const r of rows) if (await isReplyProof(secret, sender.companyId, r.id, reply.proof)) email = r;
  // (only a customer's email is forwarded, and only that can be answered so)
  if (!email || email.origin !== "external" || email.copy_of) return { why: "gone" };
  const to = addressIn(email.reply_to || "") || addressIn(email.from_addr);
  const subject = oneLine(email.subject).slice(0, 200);
  const out = await sendCompanyEmail(
    sender,
    { to, subject: /^re\s*:/i.test(subject) ? subject : `Re: ${subject || "your email"}`, body: reply.text, ...(replyFromFor(email.to_addr) ? { from: replyFromFor(email.to_addr) } : {}) },
    {
      // The same answer to the same email goes once, however often it arrives
      idempotencyKey: `owner-reply-${email.id}-${await textKey(reply.text)}`,
      fromFallback: true,
      inReplyToEmailId: email.id,
      ...(email.message_id ? { headers: { "In-Reply-To": email.message_id, References: email.message_id } } : {})
    }
  );
  if ("error" in out) return { why: out.error.replace(/^Not sent: /, "") };
  sender.sql.exec("UPDATE email SET needs_reply = 0 WHERE id = ?", email.id);
  return { sent: true };
}

async function textKey(text: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...hash.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- At the door ----------

type ReplyEnv = Pick<Env, "DB" | "COMPANY_DO" | "RESEND_API_KEY" | "BETTER_AUTH_SECRET">;

/** An email to a company's reply address (replyTagOf): sent on, dropped,
 *  or the owner is told why not. What happened, for the log. */
export async function handleOwnerReply(env: ReplyEnv, company: Pick<Company, "id" | "slug" | "user_id" | "name"> & { brand?: string | null }, mail: InboundMail, tag: { code: string; proof: string }): Promise<string> {
  const own = await ownAddresses(env.DB, company);
  if (isAutomatedEmail(mail.headers, mail.envelopeFrom ?? addressIn(mail.from), own, mail.subject)) return "automated: dropped";
  const owner = await env.DB.prepare(`SELECT email, emailVerified AS verified FROM "user" WHERE id = ?`).bind(company.user_id).first<{ email: string | null; verified: number | null }>();
  const ownerEmail = owner?.verified && owner.email ? owner.email.toLowerCase() : "";
  const name = oneLine(company.name).slice(0, 100) || "your company";
  let why: string;
  if (!ownerEmail || !isFromOwner(mail, ownerEmail)) why = `we send a reply on only when it comes from your own address${ownerEmail ? `, ${ownerEmail},` : ""} and your mail provider proves that, and this one wasn't`;
  else {
    const text = ownWords(mail.text);
    if (!text) why = "it had no text of your own above the email it answers";
    else {
      const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(company.id)) as unknown as { ownerReply: (c: { id: string; slug: string; name: string }, r: { code: string; proof: string; text: string }) => Promise<OwnerReplyOutcome> };
      const out = await stub.ownerReply({ id: company.id, slug: String(company.slug), name: company.name }, { code: tag.code, proof: tag.proof, text });
      if ("sent" in out) return "sent";
      why = out.why === "gone" ? `the email it answers isn't in ${name}'s inbox` : out.why;
    }
  }
  if (!ownerEmail) return `not sent (${why}); no confirmed address to tell`;
  if (!(await reserveDailyLimit(env.DB, `owner_reply_told:${company.id}`, TOLD_PER_DAY))) return `not sent (${why}); told enough today`;
  const brand = brandOf(company.brand ?? null);
  const follow = await followUrl(env.BETTER_AUTH_SECRET, { id: company.id, user_id: company.user_id }, tag.code, brand);
  const words = `Follow up with ${brand.name}`;
  await sendPlatformEmail(env.RESEND_API_KEY, {
    to: ownerEmail,
    brand,
    subject: `Your reply wasn't sent`,
    text: [`Your reply to an email in ${name} didn't go out: ${why}.`, "", `Answer them with your AI instead. ${words}: ${follow}`].join("\n"),
    look: { links: [{ url: follow, words }] }
  });
  return `not sent (${why}); owner told`;
}
