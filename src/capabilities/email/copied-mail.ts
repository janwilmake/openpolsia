// Copies of a person's own mailbox in the company inbox.
//
// A mail admin can have every mail to and from a mailbox (you@theirco.com,
// at Google Workspace or Microsoft 365) also delivered to the company's
// address: Google's routing "Also deliver to", a Microsoft 365 mail flow
// rule "Bcc the message to". The company address is then only an extra
// envelope recipient: the message's To and Cc name other people.
//
// The rule (copyRecipients): an inbound email is a copy when its To and Cc
// headers name at least one address and none of them is the company's
// (the address it was delivered to, <slug>@openpolsia.app and
// <slug>@firmkit.cloud, the company's own addresses (ownAddresses) and any
// address on its verified own email domains). Mail that names the company
// in To or Cc is never a copy, and neither is mail without a readable To/Cc.
//
// Whose mailbox (copyOf): sent from it when its From is a known mailbox
// (the founder's or a member's sign-in email, an address on one of the
// company's email domains in any state, or the mailbox of an earlier copy);
// else received by it: the first To/Cc address that is known, else the
// first one.
//
// A copy is never a founder instruction, never waits for a reply and starts
// no routine (inbound-mail.ts). Firmkit can't send as that mailbox, so a
// reply to a copy is refused (copyRefusal): draftReply and reply cards
// (cards.ts createCard), and sendMail or an approved card whose recipient
// and subject answer a received copy (mail.ts sendCompanyEmail,
// repliedCopy). A brand-new email is not a reply and goes as before.
import { addressIn, addressKey } from "./mail";

/** The copy of a mailbox an email is, as stored (email.copy_of) */
export interface CopyInfo {
  /** The mailbox the copy is of */
  of: string;
  /** Sent from that mailbox (its From); else received by it */
  sent: boolean;
}

/** Every address in a To or Cc header: split at commas outside quotes and
 *  angle brackets, the <address> of each part (else its bare address). */
export function headerAddresses(value: string | null | undefined): string[] {
  const v = String(value || "").slice(0, 20_000);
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
  const out: string[] = [];
  for (const p of parts) {
    const a = addressIn(p);
    if (a && !out.includes(a)) out.push(a);
    if (out.length >= 50) break;
  }
  return out;
}

/** The To and Cc addresses when the email is a copy (none of them is the
 *  company's: `ours`), else null (the company is named, or no To/Cc). */
export function copyRecipients(headers: { get(name: string): string | null }, ours: (address: string) => boolean): string[] | null {
  const list = [...headerAddresses(headers.get("to")), ...headerAddresses(headers.get("cc"))].filter((a, i, all) => all.indexOf(a) === i);
  if (!list.length || list.some(ours)) return null;
  return list;
}

/** Whose mailbox a copy is of, and whether it was sent from it (see the top). */
export function copyOf(from: string, recipients: string[], known: string[], domains: string[]): CopyInfo {
  const keys = new Set(known.filter(Boolean).map(addressKey));
  const doms = new Set(domains.filter(Boolean).map((d) => d.toLowerCase()));
  const isKnown = (a: string) => !!a && (keys.has(addressKey(a)) || doms.has(a.slice(a.lastIndexOf("@") + 1)));
  const f = addressIn(from);
  if (isKnown(f)) return { of: f, sent: true };
  return { of: recipients.find(isKnown) || recipients[0] || f, sent: false };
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

/** The copy an email to `to` with this subject answers: inReplyToEmailId
 *  when it is a copy; else a received copy from `to` (the last 60 days)
 *  in the same thread (threadSubject). null when none, or before the
 *  copy_of column exists. */
export function repliedCopy(sql: any, to: string, subject: string, inReplyToEmailId?: unknown): CopyInfo | null {
  try {
    if (inReplyToEmailId) {
      const row = [...sql.exec("SELECT copy_of, from_addr FROM email WHERE id = ?", String(inReplyToEmailId))][0] as any;
      const c = copyOfRow(row);
      if (c) return c;
    }
    const key = threadSubject(subject);
    const since = new Date(Date.now() - 60 * 86400000).toISOString();
    const rows = [...sql.exec(
      "SELECT copy_of, from_addr, subject FROM email WHERE copy_of IS NOT NULL AND origin != 'sent' AND lower(from_addr) = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 50",
      addressIn(to) || String(to || "").toLowerCase(),
      since
    )] as any[];
    for (const r of rows) {
      const c = copyOfRow(r);
      if (c && !c.sent && threadSubject(r.subject) === key) return c;
    }
  } catch {}
  return null;
}
