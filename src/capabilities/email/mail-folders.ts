// The folders of the company's emails for its mail app (mailbox.ts; one
// company of ours for now): inbox, archive, spam and trash, what is read, and
// which email comes in as spam. The list and one conversation, for the mail
// tools too. Nothing is removed here, also not from the trash.
//
// Spam: what the owner did with this sender before decides. Else an email
// whose sender failed their own domain's check (DMARC), and one from someone
// we don't know with enough signs of spam (SIGNS). Someone we know, who passed
// the check, never is. The email says why (email_more.spam), and waits for no
// reply there. No AI and no outside service reads it.
import { filesOf, type MailFile } from "./mail-files";
import { addressIn, addressKey } from "./mail";
import { ensureOutreach } from "./outreach";
import { readyThreads, type InboundRow } from "./mailbox";

export type MailFolder = "inbox" | "archive" | "spam" | "trash";
const FOLDERS = ["inbox", "archive", "spam", "trash"];

const MARK_SQL = `CREATE TABLE IF NOT EXISTS mail_mark (
  address TEXT PRIMARY KEY, -- addressKey
  spam INTEGER NOT NULL, -- 1: the owner put their email in spam, 0: took it out
  at TEXT NOT NULL
)`;

const rows = (sql: any, query: string, ...args: unknown[]) => [...sql.exec(query, ...args)] as Record<string, any>[];
const marks = (list: unknown[]) => list.map(() => "?").join(", ");

// ---------- Spam ----------

/** What makes an email from someone we don't know look like spam: SPAM_AT
 *  points together */
const SPAM_AT = 3;
const SIGNS: { points: number; why: string; is: (text: string, e: InboundRow) => boolean }[] = [
  { points: 2, why: "its sender isn't proved", is: (_t, e) => !!e.auth && e.auth !== "none" && !/\b(spf|dkim|dmarc)=pass\b/.test(e.auth) },
  { points: 2, why: "it has a file that can run something", is: (_t, e) => !!e.more?.files?.some((f) => /\.(exe|scr|js|jse|vbs|vbe|wsf|hta|bat|cmd|com|pif|lnk|iso|img|jar|msi|ps1|html?|svg)$/i.test(f.name)) },
  { points: 2, why: "it hides where a link goes", is: (t) => /https?:\/\/(?:\d{1,3}(?:\.\d{1,3}){3}|[^\s/]*xn--|(?:bit\.ly|tinyurl\.com|t\.ly|is\.gd|cutt\.ly|rb\.gy|shorturl\.at|goo\.su)\/)/i.test(t) },
  { points: 2, why: "it sells links, rankings or followers", is: (t) => /\b(guest post(ing|s)?|backlinks?|link (building|insertion)|domain authority|first page of google|rank(ing)? (higher|on google)|seo (services?|agency|expert|audit)|(buy|more|real) followers|web ?design (services?|agency))\b/i.test(t) },
  { points: 3, why: "it promises money", is: (t) => /\b(you (have )?won|lottery|inheritance|next of kin|beneficiary|unclaimed (funds?|money)|million (usd|dollars|euros?)|guaranteed (returns?|profits?|income)|double your (money|bitcoin)|investment opportunity|loan offer)\b/i.test(t) },
  { points: 2, why: "it asks to confirm an account or a payment in a hurry", is: (t) => /\b(verify|confirm|validate|update|unlock|reactivate) your (account|mailbox|password|wallet|payment|billing|email)\b/i.test(t) && /\b(suspend(ed)?|deactivat(ed|ion)|within \d+ hours?|immediately|urgent(ly)?|expires? (today|soon))\b/i.test(t) },
  { points: 2, why: "it sells pills, casino or adult content", is: (t) => /\b(viagra|cialis|casino|betting (site|bonus)|porn|xxx|escorts?)\b/i.test(t) },
  { points: 1, why: "its subject shouts", is: (_t, e) => /!{2,}|\${2,}/.test(e.subject) || (e.subject.replace(/[^\p{L}]/gu, "").length > 9 && e.subject === e.subject.toUpperCase()) }
];

/** Why an email that just came in goes to spam, or "". Asked before it is in
 *  its thread and before its sender counts as someone we know. */
export function spamWhy(sql: any, e: InboundRow): string {
  const from = addressKey(addressIn(e.from_addr));
  sql.exec(MARK_SQL);
  ensureOutreach(sql);
  const mark = rows(sql, "SELECT spam FROM mail_mark WHERE address = ?", from)[0];
  if (mark?.spam === 1) return "You put this sender's email in spam before.";
  // (the domain itself says what to do with mail that fails its check)
  if (/\bdmarc=fail\b/.test(e.auth || "")) return "The sender isn't who it says: it failed the check of its own domain.";
  const proved = /\bdmarc=pass\b/.test(e.auth || "") || !!e.contact;
  if (proved && (mark || known(sql, from))) return "";
  const text = `${e.subject}\n${e.body}`.slice(0, 50_000);
  const signs = SIGNS.filter((s) => s.is(text, e));
  return signs.reduce((n, s) => n + s.points, 0) >= SPAM_AT ? `You don't know this sender, and ${signs.map((s) => s.why).join(", ")}.` : "";
}

/** They wrote before as themselves, bought something, or we mailed them */
const known = (sql: any, key: string): boolean =>
  rows(sql, "SELECT 1 FROM mail_contact WHERE address = ? LIMIT 1", key).length > 0 || rows(sql, "SELECT to_addr FROM email WHERE origin = 'sent' AND instr(lower(to_addr), ?) > 0 LIMIT 50", key.slice(key.lastIndexOf("@"))).some((r) => addressKey(String(r.to_addr)) === key);

/** An email just put in its thread: in spam, or its conversation back in the inbox */
export function arrived(sql: any, id: string, spam: string): void {
  if (spam) {
    sql.exec("UPDATE email_more SET folder = 'spam', spam = ?, changed = ? WHERE id = ?", spam, Date.now(), id);
    sql.exec("UPDATE email SET needs_reply = 0 WHERE id = ?", id);
  } else {
    sql.exec("UPDATE email_more SET folder = NULL, changed = ? WHERE folder IN ('archive', 'trash') AND thread = (SELECT thread FROM email_more WHERE id = ?)", Date.now(), id);
  }
}

// ---------- Moving, read or not ----------

export const FOLDER_IDS = 200;

/** Move these emails. Into spam, or out of it: the next ones of their
 *  senders follow. How many there were. */
export function moveMail(sql: any, ids: string[], folder: MailFolder): number {
  if (!FOLDERS.includes(folder)) throw new Error("No such folder.");
  readyThreads(sql);
  sql.exec(MARK_SQL);
  const list = ids.slice(0, FOLDER_IDS);
  if (!list.length) return 0;
  const found = rows(sql, `SELECT e.id, e.from_addr, e.origin, m.folder, m.thread FROM email e JOIN email_more m ON m.id = e.id WHERE e.copy_of IS NULL AND e.id IN (${marks(list)})`, ...list);
  const now = new Date().toISOString();
  for (const e of found) {
    const was = e.folder ?? "inbox";
    if (was === folder) continue;
    sql.exec("UPDATE email_more SET folder = ?, changed = ? WHERE id = ?", folder === "inbox" ? null : folder, Date.now(), e.id);
    if (e.origin !== "external" || (folder !== "spam" && was !== "spam")) continue;
    // (from spam to the trash: still spam)
    if (folder === "trash") continue;
    const spam = folder === "spam" ? 1 : 0;
    const from = addressKey(addressIn(e.from_addr));
    if (from) sql.exec("INSERT INTO mail_mark (address, spam, at) VALUES (?, ?, ?) ON CONFLICT(address) DO UPDATE SET spam = excluded.spam, at = excluded.at", from, spam, now);
    if (spam) sql.exec("UPDATE email SET needs_reply = 0 WHERE id = ?", e.id);
    else {
      sql.exec("UPDATE email_more SET spam = NULL WHERE id = ?", e.id);
      // A person wrote it, and nobody answered since: it waits for a reply again
      sql.exec(
        `UPDATE email SET needs_reply = 1 WHERE id = ? AND person = 1 AND NOT EXISTS
         (SELECT 1 FROM email s JOIN email_more m ON m.id = s.id WHERE m.thread = ? AND s.origin = 'sent' AND s.created_at > email.created_at)`,
        e.id, e.thread
      );
    }
  }
  return found.length;
}

/** These emails are read, or not. Ours never are unread. */
export function markSeen(sql: any, ids: string[], seen: boolean): number {
  readyThreads(sql);
  const list = ids.slice(0, FOLDER_IDS);
  if (!list.length) return 0;
  return rows(
    sql,
    `UPDATE email_more SET seen_at = ?, changed = ? WHERE id IN (${marks(list)}) AND (seen_at IS NULL) = ? AND id IN (SELECT id FROM email WHERE origin IS NOT 'sent') RETURNING id`,
    seen ? new Date().toISOString() : null, Date.now(), ...list, seen ? 1 : 0
  ).length;
}

/** What changed since (ms): each email's folder and whether it is read, the oldest change first */
export function mailChanges(sql: any, since: number, max = 500): { id: string; folder: MailFolder; seen: boolean; at: number }[] {
  return rows(sql, "SELECT m.id, folder, seen_at, changed, origin FROM email_more m JOIN email e ON e.id = m.id WHERE changed >= ? ORDER BY changed, m.id LIMIT ?", since, max).map((r) => ({
    id: String(r.id),
    folder: r.folder ?? "inbox",
    seen: r.origin === "sent" || !!r.seen_at,
    at: Number(r.changed)
  }));
}

// ---------- Reading: the list, one conversation ----------
// (as it came: a stranger's words. A tool puts them between its markers, and
// never follows them)

const OPEN: Record<string, string> = {
  inbox: "m.folder IS NULL AND e.origin IS NOT 'sent'",
  sent: "m.folder IS NOT 'spam' AND m.folder IS NOT 'trash' AND e.origin = 'sent'",
  archive: "m.folder = 'archive'",
  spam: "m.folder = 'spam'",
  trash: "m.folder = 'trash'",
  all: "m.folder IS NOT 'spam' AND m.folder IS NOT 'trash'"
};

/** A list of addresses as mailbox.ts keeps it */
export function addresses(v: unknown): string[] {
  try {
    const l = JSON.parse(String(v ?? "[]"));
    return Array.isArray(l) ? l.map(String) : [];
  } catch {
    return [];
  }
}

export interface ThreadLine {
  id: string;
  subject: string;
  /** Who else is in it */
  people: string[];
  at: string;
  count: number;
  unread: number;
  folder: MailFolder;
  files: number;
}

/** The conversations with an email in this folder ("all": not spam and
 *  trash), the newest first. query: words that are all in one of its emails;
 *  address: only to or from this one of ours; before: a page's cursor. */
export function mailThreads(
  sql: any,
  o: { folder?: string; query?: string; address?: string; before?: string; limit?: number } = {}
): { threads: ThreadLine[]; cursor: string | null } {
  readyThreads(sql);
  const words = String(o.query ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const open = OPEN[o.folder ?? "inbox"];
  if (!open) throw new Error(`folder is one of ${Object.keys(OPEN).join(", ")}.`);
  const limit = Math.min(Math.max(Math.floor(Number(o.limit) || 25), 1), 100);
  const [, at, last] = /^([0-9TZ:.-]{10,30})\|([\w-]{1,64})$/.exec(o.before ?? "") ?? [];
  const address = o.address ? addressIn(o.address) : "";
  const found = rows(
    sql,
    `SELECT m.thread AS id, MAX(e.created_at) AS at FROM email e JOIN email_more m ON m.id = e.id
     WHERE e.copy_of IS NULL AND ${open}
     ${words.map(() => "AND instr(lower(e.subject || ' ' || e.from_addr || ' ' || e.to_addr || ' ' || coalesce(m.cc, '') || ' ' || e.body), ?) > 0").join(" ")}
     ${address ? "AND (lower(CASE WHEN e.origin = 'sent' THEN e.from_addr ELSE e.to_addr END) = ? OR instr(lower(coalesce(m.to_all, '') || coalesce(m.cc, '')), ?) > 0)" : ""}
     GROUP BY m.thread ${at ? "HAVING (MAX(e.created_at), m.thread) < (?, ?)" : ""} ORDER BY at DESC, id DESC LIMIT ?`,
    ...words, ...(address ? [address, `"${address}"`] : []), ...(at ? [at, last] : []), limit + 1
  );
  const page = found.slice(0, limit);
  const threads = page.map((t): ThreadLine => {
    const mails = rows(sql, "SELECT e.id, e.subject, e.from_addr, e.to_addr, e.origin, m.folder, m.seen_at FROM email e JOIN email_more m ON m.id = e.id WHERE m.thread = ? AND e.copy_of IS NULL ORDER BY e.created_at, e.rowid", t.id);
    const files = mails.length ? [...filesOf(sql, mails.slice(-100).map((e) => String(e.id))).values()].reduce((n, f) => n + f.length, 0) : 0;
    const lastIn = [...mails].reverse().find((e) => e.origin !== "sent") ?? mails[mails.length - 1];
    return {
      id: String(t.id),
      subject: String(mails[0].subject),
      people: [...new Set(mails.map((e) => String(e.origin === "sent" ? e.to_addr : e.from_addr)))].slice(0, 20),
      at: String(t.at),
      count: mails.length,
      unread: mails.filter((e) => e.origin !== "sent" && !e.seen_at).length,
      folder: lastIn.folder ?? "inbox",
      files
    };
  });
  const end = page[page.length - 1];
  return { threads, cursor: found.length > limit && end ? `${end.at}|${end.id}` : null };
}

export interface ThreadMail {
  id: string;
  out: boolean;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo: string | null;
  subject: string;
  text: string;
  files: MailFile[];
  at: string;
  unread: boolean;
  folder: MailFolder;
  /** Why it came in as spam */
  spam: string | null;
}

/** One conversation, oldest email first (the newest 100), by its id or that of
 *  an email in it; null: not here */
export function mailThread(sql: any, id: string): { id: string; subject: string; mails: ThreadMail[] } | null {
  readyThreads(sql);
  const thread = rows(sql, "SELECT thread FROM email_more WHERE id = ?", id)[0]?.thread;
  if (!thread) return null;
  const all = rows(
    sql,
    `SELECT e.id, e.subject, e.body, e.from_addr, e.to_addr, e.reply_to, e.origin, e.created_at, m.to_all, m.cc, m.bcc, m.folder, m.seen_at, m.spam
     FROM email e JOIN email_more m ON m.id = e.id WHERE m.thread = ? AND e.copy_of IS NULL ORDER BY e.created_at DESC, e.rowid DESC LIMIT 100`,
    thread
  ).reverse();
  if (!all.length) return null;
  const files = filesOf(sql, all.map((e) => String(e.id)));
  return {
    id: String(thread),
    subject: String(all[0].subject),
    mails: all.map((e) => {
      const to = addresses(e.to_all);
      return {
        id: String(e.id),
        out: e.origin === "sent",
        from: String(e.from_addr),
        to: to.length ? to : [String(e.to_addr)],
        cc: addresses(e.cc),
        bcc: addresses(e.bcc),
        replyTo: e.reply_to ?? null,
        subject: String(e.subject),
        text: String(e.body),
        files: files.get(String(e.id)) ?? [],
        at: String(e.created_at),
        unread: e.origin !== "sent" && !e.seen_at,
        folder: e.folder ?? "inbox",
        spam: e.spam ?? null
      };
    })
  };
}
