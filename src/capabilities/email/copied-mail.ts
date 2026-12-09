// Copies of a person's own mailbox in the company inbox.
//
// A mail admin can have every mail to and from a mailbox (you@theirco.com,
// at Google Workspace or Microsoft 365) also delivered to the company's
// address: Google's routing "Also deliver to", a Microsoft 365 mail flow
// rule "Bcc the message to". The company address is then only an extra
// envelope recipient: the message's To and Cc name other people.
//
// The rule (copiedFrom in inbound-mail.ts, copyRecipients, copyOf): an
// inbound email is a copy when
// 1. its To and Cc headers name at least one address and none of them is
//    the company's (the address it was delivered to, <slug>@openpolsia.app
//    and <slug>@firmkit.cloud, the company's own addresses (ownAddresses)
//    and any address on its verified own email domains), all of them
//    checked; and
// 2. its From or one of those To/Cc addresses is a known mailbox: the
//    sign-in email of the owner or a member, the email of a pending member
//    invite, or an address on one of the company's email domains (any
//    state).
// Mail that names the company in To or Cc, has no readable To/Cc, or names
// no known mailbox (a lead's Bcc to the company, a forward or alias that
// keeps the original To) is ordinary mail, as before.
//
// Whose mailbox (copyOf): sent from it when its From is a known mailbox,
// else received by the first known To/Cc address. Never a guess.
//
// A copy is never a founder instruction, never waits for a reply and starts
// no routine (inbound-mail.ts). Firmkit can't send as that mailbox, so a
// reply to a copy is refused (copyRefusal, repliedCopy): draftReply and
// reply cards (cards.ts createCard) and sending (mail.ts sendCompanyEmail),
// by the answered email's id when there is one, else when the recipient
// (the copy's From or Reply-To) and the thread subject answer a received
// copy. A brand-new email is not a reply and goes as before.
import { addressIn, addressKey } from "./mail";

/** The copy of a mailbox an email is, as stored (email.copy_of) */
export interface CopyInfo {
  /** The mailbox the copy is of */
  of: string;
  /** Sent from that mailbox (its From); else received by it */
  sent: boolean;
}

/** Every address in a To or Cc header: split at commas outside quotes and
 *  angle brackets, the <address> of each part (else its bare address). All
 *  of them: the "is it ours" check must see every one. */
export function headerAddresses(value: string | null | undefined): string[] {
  const v = String(value || "");
  const parts: string[] = [];
  let cur = "";
  let quoted = false;
  let angle = false;
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (quoted) {
      if (c === "\\") cur += c + (v[++i] ?? "");
      else {
        if (c === '"') quoted = false;
        cur += c;
      }
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "<") angle = true;
    else if (c === ">") angle = false;
    if ((c === "," || c === ";") && !angle) {
      parts.push(cur);
      cur = "";
    } else cur += c;
  }
  parts.push(cur);
  const out = new Set<string>();
  for (const p of parts) {
    const a = addressIn(p);
    if (a) out.add(a);
  }
  return [...out];
}

/** Every To and Cc address when none of them is the company's (`ours`),
 *  else null (the company is named, or no To/Cc). */
export function copyRecipients(headers: { get(name: string): string | null }, ours: (address: string) => boolean): string[] | null {
  const list = [...new Set([...headerAddresses(headers.get("to")), ...headerAddresses(headers.get("cc"))])];
  if (!list.length || list.some(ours)) return null;
  return list;
}

/** Whose mailbox a copy is of (see the top): sent from its From when that
 *  is known, else received by the first known recipient; null when no
 *  address is a known mailbox (then it is not a copy). */
export function copyOf(from: string, recipients: string[], known: string[], domains: string[]): CopyInfo | null {
  const keys = new Set(known.filter(Boolean).map(addressKey));
  const doms = new Set(domains.filter(Boolean).map((d) => d.toLowerCase()));
  const isKnown = (a: string) => !!a && (keys.has(addressKey(a)) || doms.has(a.slice(a.lastIndexOf("@") + 1)));
  const f = addressIn(from);
  if (isKnown(f)) return { of: f, sent: true };
  const r = recipients.find(isKnown);
  return r ? { of: r, sent: false } : null;
}

/** A stored row's copy, or null (email.copy_of; sent: its From is the mailbox). */
export function copyOfRow(row: { copy_of?: unknown; from_addr?: unknown } | null | undefined): CopyInfo | null {
  const of = typeof row?.copy_of === "string" ? row.copy_of : "";
  if (!of) return null;
  return { of, sent: addressIn(String(row?.from_addr || "")) === of };
}

/** The marker listMail and readMail show on a copy. */
export function copyMarker(row: { copy_of?: unknown; from_addr?: unknown }): { copy: "sent" | "received"; copy_of: string } | Record<string, never> {
  const c = copyOfRow(row);
  return c ? { copy: c.sent ? "sent" : "received", copy_of: c.of } : {};
}

/** Why a reply to this copy isn't sent, and what to do instead. `company`:
 *  the company's address (hosts.ts companyAddress; each brand's text shows its own). */
export function copyRefusal(copy: CopyInfo, company: string): string {
  if (copy.sent) return `This is a copy of mail ${copy.of} sent from their own mailbox: there is nothing to answer.`;
  return (
    `This is a copy of mail to ${copy.of} (their own mailbox). OpenPolsia doesn't send as that address: reply as it through the company's own sender app if it has one (listApps), or draft the text for the founder. ` +
    `Never from ${company}.`
  );
}

/** A subject without its Re:/Fwd: prefixes, for "the same thread". */
export function threadSubject(subject: unknown): string {
  let s = String(subject || "").trim().toLowerCase();
  for (let i = 0; i < 10; i++) {
    const next = s.replace(/^(re|fw|fwd|aw|sv|wg|antw)\s*(\[\d+\])?\s*:\s*/i, "");
    if (next === s) break;
    s = next;
  }
  return s.replace(/\s+/g, " ");
}

/** The copy an email to `to` with this subject answers. With
 *  inReplyToEmailId: that email's copy, or null when it is not one (a
 *  reply-all that names the company is ordinary mail, whatever its thread).
 *  Without: a received copy (the last 60 days) from `to`, or with `to` as
 *  its Reply-To, in the same thread (threadSubject). null when none, or
 *  before the copy_of column exists. */
export function repliedCopy(sql: any, to: string, subject: string, inReplyToEmailId?: unknown): CopyInfo | null {
  try {
    if (inReplyToEmailId) {
      const row = [...sql.exec("SELECT copy_of, from_addr FROM email WHERE id = ?", String(inReplyToEmailId))][0] as any;
      return copyOfRow(row);
    }
    const key = threadSubject(subject);
    const addr = addressIn(to) || String(to || "").toLowerCase();
    const since = new Date(Date.now() - 60 * 86400000).toISOString();
    const rows = [...sql.exec(
      "SELECT copy_of, from_addr, subject FROM email WHERE copy_of IS NOT NULL AND origin != 'sent' AND (lower(from_addr) = ? OR lower(reply_to) = ?) AND created_at >= ? ORDER BY created_at DESC LIMIT 50",
      addr,
      addr,
      since
    )] as any[];
    for (const r of rows) {
      const c = copyOfRow(r);
      if (c && !c.sent && threadSubject(r.subject) === key) return c;
    }
  } catch {}
  return null;
}
