// One email from the company goes out (mail.ts sendCompanyEmail: sendMail,
// approved reply cards, an owner's reply by email, our own mail app), loaded
// behind late(). Before Resend gets it: the sender (resolveFrom), who it may
// go to (outreach.ts recipientGate) and the day's limit.
//
// To several people (to, cc, bcc; our own mail app, and a card of draftMail):
// - each address passes the same gate and takes its own place of every
//   limit; one that may not be mailed and nothing goes out;
// - not with someone who only signed up: that email carries their own link
//   to stop it, and the others would get it too;
// - it isn't always clear from Resend's events whose mailbox bounced: the tag
//   op_many keeps app-mail.ts (bouncedOf) from blocking the wrong person. To
//   the company's pause such an email is one email to one person, with at
//   most one bounce; to the breaker every person and every bounce counts.
import { requireResend } from "../../platform/dpa-waits";
import { isPaidCompany, paidCeiling, payLifts } from "../../platform/paid-limits";
import { companyAddress, companyAddresses } from "../../platform/hosts";
import { DEFAULT_BRAND, brandMail, companyBrand } from "../../platform/brand";
import { recordDomain, recordRefused, recordSent } from "./mail-record";
import { COMPANY_MAIL_KIND, countCompanyMailSent, optOutExtras, recipientGate } from "./outreach";
import { copyRefusal, repliedCopy } from "./copied-mail";
import { answerHeaders, threadMail } from "./mailbox";
import { fileName, keepSent } from "./mail-files";
import { readAttached } from "./mail-attach";
import { keepHtml } from "./mail-html";
import { markdownText, markdownToHtml } from "./newsletter";
import {
  DAILY_EMAIL_LIMIT,
  MAILBOX_COMPANY,
  recordSentFrom,
  releaseDailyCount,
  replyCopyOn,
  resendSend,
  reserveMailQuota,
  resolveFrom,
  shortHash,
  singleAddress,
  undeliverable,
  verifiedMailDomains,
  type CompanyMail,
  type CompanyMailOptions,
  type MailSender,
  type SendResult
} from "./mail";

export const MAIL_OUT = {
  /** to, cc and bcc together */
  people: 20,
  files: 20,
  /** Of one email's files together: they are in the company object's memory,
   *  and a third larger on their way out */
  bytes: 10 * 1024 * 1024
} as const;

/** The addresses of an email, each person once (to before cc before bcc);
 *  or what is wrong with them */
function peopleOf(mail: CompanyMail): { to: string[]; cc: string[]; bcc: string[]; all: string[] } | { error: string } {
  const seen = new Set<string>();
  const out = { to: [] as string[], cc: [] as string[], bcc: [] as string[] };
  for (const kind of ["to", "cc", "bcc"] as const) {
    const given = kind === "to" && !Array.isArray(mail.to) ? [mail.to] : mail[kind] ?? [];
    for (const g of given as string[]) {
      const a = singleAddress(g);
      if (!a) return { error: Array.isArray(mail.to) ? `Not sent: "${String(g).slice(0, 100)}" isn't one valid email address.` : "Not sent: give exactly one valid recipient address." };
      if (undeliverable(a)) return { error: Array.isArray(mail.to) ? `Not sent: ${a} can't receive email.` : "Not sent: this address can't receive email." };
      if (seen.has(a.toLowerCase())) continue;
      seen.add(a.toLowerCase());
      out[kind].push(a);
    }
  }
  const all = [...out.to, ...out.cc, ...out.bcc];
  if (!out.to.length) return { error: "Not sent: give at least one address to send it to." };
  if (all.length > MAIL_OUT.people) return { error: `Not sent: an email can go to at most ${MAIL_OUT.people} people.` };
  return { ...out, all };
}

/** op_many: how many are in `to`, and who is first (app-mail.ts bouncedOf) */
export const manyTag = async (to: string[]): Promise<string> => `${to.length}-${await shortHash(to[0].toLowerCase())}`;

/** An email's Markdown as a plain page: no look of ours, it is a person's letter */
const formatted = (md: string): string => `<!doctype html><html><body style="font:15px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif">${markdownToHtml(md)}</body></html>`;

function base64(data: Uint8Array): string {
  let s = "";
  // (a multiple of 3: the parts join into one base64 text)
  for (let i = 0; i < data.length; i += 24_576) s += btoa(String.fromCharCode(...data.subarray(i, i + 24_576)));
  return s;
}

/** Send one email from the company. mail.from: the address to send from
 *  (resolveFrom), refused when the company may not use it; with
 *  opts.fromFallback (a reply) the default address instead. Refused to
 *  someone who never wrote or signed up (outreach.ts recipientGate);
 *  opts.callGuest: the follow-up card of a call; opts.contactedVia: how
 *  they contacted the company or founder elsewhere (sendMail); opts.headers: of
 *  an answer, when the caller has them already; opts.emailId:
 *  the id it is stored under (a reply card's own, so a draft keeps its id
 *  once it is sent), unless an email has it already. */
export async function postCompanyEmail(from: MailSender, mail: CompanyMail, opts: CompanyMailOptions = {}): Promise<SendResult> {
  const sql = from.sql;
  // A company that holds customer data: Resend only with a DPA (subprocessors.ts)
  const noDpa = from.db && from.companyId ? await requireResend(from.db, from.companyId) : null;
  if (noDpa) return { error: `Not sent: ${noDpa}` };
  const rows = await verifiedMailDomains(from.db, from.companyId);
  const brand = from.brand || (await companyBrand(from.db, from.companyId));
  let identity = resolveFrom(from.companySlug, rows, mail.from, brand);
  if ("error" in identity && opts.fromFallback) identity = resolveFrom(from.companySlug, rows, undefined, brand);
  if ("error" in identity) return { error: `Not sent: ${identity.error}` };
  let fromAddr = identity.address;
  if (identity.custom) await recordSentFrom(from.db, from.companyId, fromAddr);

  const people = peopleOf(mail);
  if ("error" in people) return people;
  const to = people.to[0];
  const many = people.all.length > 1;
  const attached = mail.attached?.length ? await readAttached({ env: from.env, sql, companyId: from.companyId ?? "" }, mail.attached) : [];
  if ("error" in attached) return attached;
  const files = [...(mail.files ?? []), ...attached];
  if (files.length > MAIL_OUT.files) return { error: `Not sent: an email can have at most ${MAIL_OUT.files} files.` };
  if (files.reduce((n, f) => n + f.data.byteLength, 0) > MAIL_OUT.bytes) return { error: `Not sent: the files of one email can be at most ${MAIL_OUT.bytes / 1024 / 1024} MB together.` };
  // A reply to a copy of someone's own mailbox (copied-mail.ts): Firmkit
  // can't send as that mailbox, and never answers it from the company's
  for (const a of people.all) {
    const copy = repliedCopy(sql, a, mail.subject, opts.inReplyToEmailId);
    if (copy) return { error: `Not sent: ${copyRefusal(copy, companyAddress(from.companySlug))}` };
  }
  // What was taken of the limits, given back when it doesn't go
  const taken: (() => void)[] = [];
  const giveBack = () => taken.splice(0).forEach((f) => f());
  let optOut = false;
  let elsewhere = false;
  for (const a of people.all) {
    const gate = await recipientGate(from, a, { callGuest: opts.callGuest === true, replyTo: opts.inReplyToEmailId, contactedVia: opts.contactedVia });
    if ("error" in gate) {
      giveBack();
      return { error: gate.error };
    }
    if (gate.release) taken.push(gate.release);
    if (gate.optOut && many) {
      giveBack();
      return { error: `Not sent: ${a} never wrote to the company, so an email to them carries their own link to stop it. Send it to them alone.` };
    }
    optOut ||= !!gate.optOut;
    elsewhere ||= !!gate.elsewhere;
  }
  // (only asked whether it may: nothing is taken)
  if (opts.check) {
    giveBack();
    return { sent: true, resend_id: "check", email_id: "" };
  }
  const paid = from.db ? await isPaidCompany(from.db, from.companyId) : false;
  const limit = paidCeiling(DAILY_EMAIL_LIMIT, paid);
  for (const _ of people.all) {
    if (!reserveMailQuota(sql, limit)) {
      giveBack();
      return {
        error: many
          ? `Not sent: this company can send ${limit} emails a day, each person counts as one, and ${people.all.length} don't fit in today any more. Try again tomorrow.`
          : `Not sent: this company already sent ${limit} emails today (the daily limit). Try again tomorrow.${paid ? "" : payLifts(null, false, true)}`
      };
    }
    taken.push(() => releaseDailyCount(sql, "mail"));
  }
  let body = mail.formatted ? markdownText(mail.body) : mail.body;
  let headers = opts.headers;
  // Every company email carries its company, so a complaint about it is
  // known (outreach.ts: the pair is blocked)
  const tags = from.companyId
    ? [
        { name: "op_company", value: from.companyId },
        { name: "op_kind", value: COMPANY_MAIL_KIND },
        ...(many ? [{ name: "op_many", value: await manyTag(people.to) }] : [])
      ]
    : undefined;
  if (optOut) {
    const extras = await optOutExtras(from, to, body);
    body = extras.body;
    headers = { ...(headers || {}), ...extras.headers };
  }
  // (with the line to stop: as text only)
  const html = mail.formatted && !optOut ? formatted(mail.body) : undefined;
  const mailbox = from.companySlug === MAILBOX_COMPANY;
  if (mailbox && opts.inReplyToEmailId && !opts.headers) {
    try {
      headers = { ...headers, ...answerHeaders(sql, opts.inReplyToEmailId) };
    } catch (e) {
      console.error("answer sent without its thread's headers", String(e).slice(0, 200));
    }
  }
  const kind = elsewhere ? "first_contact" : "reply";
  const note = optOut ? { note: `OpenPolsia added a link to stop email from the company${mail.formatted ? ", so it went out as plain text" : ""}.` } : {};
  // Replies also to the sender's own mailbox (setReplyCopy)
  const replyTo: string | string[] | null = identity.replyTo && replyCopyOn(sql, fromAddr) ? [identity.replyTo, fromAddr] : identity.replyTo;
  const store = async (resendId?: string) => {
    const used = [...sql.exec("SELECT id FROM email WHERE id = ?", opts.emailId || "")].length;
    const emailId = (!used && opts.emailId) || crypto.randomUUID();
    sql.exec(
      "INSERT INTO email (id, subject, body, from_addr, to_addr, origin, created_at) VALUES (?, ?, ?, ?, ?, 'sent', ?)",
      emailId,
      mail.subject,
      body,
      fromAddr,
      to,
      new Date().toISOString()
    );
    try {
      if (mailbox) threadMail(sql, emailId, { resendId, answers: opts.inReplyToEmailId, toAll: people.to, cc: people.cc, bcc: people.bcc });
      if (mailbox && html) keepHtml(sql, emailId, html);
    } catch (e) {
      console.error("email not put in a thread", String(e).slice(0, 200));
    }
    // (a card's; the mail app keeps its own: mailbox-send.ts. It is out: its
    // card doesn't wait for the copies)
    if (mailbox && from.files && attached.length) from.files.later(keepSent(from.files, emailId, attached));
    if (from.db && !from.mailDryRun) await countCompanyMailSent(from.db, from.companyId, people.all.length);
    return emailId;
  };

  if (from.mailDryRun) {
    return { sent: true, resend_id: "dry-run", email_id: await store(), dryRun: true, ...note };
  }

  const attachments = files.map((f) => ({ filename: fileName(f.name), content: base64(f.data) }));
  const payload = (address: string, replyTo: string | string[] | null) => ({
    from: `${from.companyName} <${address}>`,
    to: people.to,
    ...(people.cc.length ? { cc: people.cc } : {}),
    ...(people.bcc.length ? { bcc: people.bcc } : {}),
    subject: mail.subject,
    text: body,
    ...(html ? { html } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(replyTo ? { reply_to: replyTo } : {}),
    ...(headers && Object.keys(headers).length ? { headers } : {}),
    ...(tags ? { tags } : {})
  });
  // A brand address whose mail domain isn't (any more) verified at
  // Resend: from <slug>@openpolsia.app instead (it receives too, so no
  // Reply-To). The same key within 24 hours is sent only once by Resend
  const fallback = companyAddress(from.companySlug);
  const mayFallBack = fromAddr !== fallback && companyAddresses(from.companySlug).includes(fromAddr);
  const sent = await resendSend(from.resendApiKey, payload(fromAddr, replyTo), opts.idempotencyKey, mayFallBack ? { fallback: payload(fallback, null) } : {});
  if (sent.fellBack) {
    console.log(`company email: ${fromAddr.slice(fromAddr.lastIndexOf("@") + 1)} not verified at Resend, sent from ${brandMail(DEFAULT_BRAND).companyMailDomain}`);
    fromAddr = fallback;
  }
  if (!sent.ok && sent.status === 0) {
    giveBack();
    return { error: "Failed to send email", details: sent.message, unsure: true };
  }

  const domain = recordDomain(from.companySlug, fromAddr);
  if (!sent.ok) {
    giveBack();
    recordRefused(sql, kind, domain);
    // (409: this key went out before with another text, or is being sent now)
    return { error: "Failed to send email", details: sent.message, ...(sent.status >= 500 || sent.status === 408 || sent.status === 409 ? { unsure: true as const } : {}) };
  }

  const resendId = sent.id;
  // (one email, whose events have one id: to several it counts as one)
  recordSent(sql, { resendId, kind, domain, to });
  return { sent: true, resend_id: resendId, email_id: await store(resendId), ...note };
}
