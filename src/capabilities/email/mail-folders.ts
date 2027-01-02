// The folders of the company's emails for its mail app (mailbox.ts; one
// company of ours for now): inbox, archive, spam and trash, what is read, and
// which email comes in as spam. The list and one conversation, for the mail
// tools too. Nothing is removed here, also not from the trash.
//
// Spam, in this order: an answer that names an email of ours never is; what
// the owner did with this sender before decides; an email that failed the check
// of the domain it names is; and one with enough signs of spam (SIGNS), unless
// we mailed its sender before or they bought something. The email says why
// (email_more.spam), and waits for no reply there. No AI and no outside
// service reads it.
import { filesOf, type MailFile } from "./mail-files";
import { addressIn, addressKey } from "./mail";
import { ensureOutreach, mailDomains, recordContact } from "./outreach";
import { readyThreads, refsOf, type InboundRow } from "./mailbox";

export type MailFolder = "inbox" | "archive" | "spam" | "trash";
const FOLDERS = ["inbox", "archive", "spam", "trash"];

const MARK_SQL = `CREATE TABLE IF NOT EXISTS mail_mark (
  sender TEXT NOT NULL, -- senderOf
  proved INTEGER NOT NULL, -- 1: the marked email proved its sender
  spam INTEGER NOT NULL, -- 1: the owner put their email in spam, 0: took it out
  at TEXT NOT NULL,
  PRIMARY KEY (sender, proved)
)`;

const rows = (sql: any, query: string, ...args: unknown[]) => [...sql.exec(query, ...args)] as Record<string, any>[];
// (one value, however many: an object's SQLite takes 100)
const IDS = "(SELECT value FROM json_each(?))";

// ---------- Spam ----------

/** What makes an email look like spam: SPAM_AT points together, one more when
 *  its sender wrote before. No sign is enough alone. */
const SPAM_AT = 3;
const SIGNS: { points: number; why: string; is: (text: string, e: InboundRow) => boolean }[] = [
  { points: 2, why: "its sender isn't proved", is: (_t, e) => !!e.auth && e.auth !== "none" && !/\b(spf|dkim|dmarc)=pass\b/.test(e.auth) },
  { points: 2, why: "it has a file that can run something", is: (_t, e) => hasFile(e, /\.(exe|scr|js|jse|vbs|vbe|wsf|hta|bat|cmd|com|pif|lnk|iso|img|jar|msi|ps1)$/i) },
  { points: 1, why: "it has a web page as a file", is: (_t, e) => hasFile(e, /\.(html?|svg)$/i) },
  { points: 2, why: "it hides where a link goes", is: (t) => /https?:\/\/(?:\d{1,3}(?:\.\d{1,3}){3}|[^\s/]*xn--|(?:bit\.ly|tinyurl\.com|t\.ly|is\.gd|cutt\.ly|rb\.gy|shorturl\.at|goo\.su)\/)/i.test(t) },
  { points: 2, why: "it sells links, rankings or followers", is: (t) => /\b(guest post(ing|s)?|backlinks?|link (building|insertion)|domain authority|first page of google|rank(ing)? (higher|on google)|seo (services?|agency|expert|audit)|(buy|more|real) followers|web ?design (services?|agency))\b/i.test(t) },
  { points: 2, why: "it promises money", is: (t) => /\b(you (have )?won|lottery|inheritance|next of kin|unclaimed (funds?|money)|guaranteed (returns?|profits?|income)|double your (money|bitcoin))\b/i.test(t) },
  { points: 2, why: "it asks to confirm an account or a payment in a hurry", is: (t) => /\b(verify|confirm|validate|update|unlock|reactivate) your (account|mailbox|password|wallet|payment|billing|email)\b/i.test(t) && /\b(suspend(ed)?|deactivat(ed|ion)|within \d+ hours?|immediately|urgent(ly)?|expires? (today|soon))\b/i.test(t) },
  { points: 2, why: "it sells pills, casino or adult content", is: (t) => /\b(viagra|cialis|casino|betting (site|bonus)|porn|xxx|escorts?)\b/i.test(t) },
  // (not in a script without capitals)
  { points: 1, why: "its subject shouts", is: (_t, e) => /!{2,}|\${2,}/.test(e.subject) || (e.subject.replace(/[^\p{L}]/gu, "").length > 9 && e.subject === e.subject.toUpperCase() && e.subject !== e.subject.toLowerCase()) }
];
// (a picture in the text, such as a signature's, is no file to open)
const hasFile = (e: InboundRow, name: RegExp): boolean => !!e.more?.files?.some((f) => !f.inline && name.test(f.name));

/** What they wrote, without the email they quote */
const ownText = (body: string): string =>
  body
    .slice(0, 50_000)
    .split(/^(?:-{2,} ?(?:original message|oorspronkelijk bericht|ursprüngliche nachricht).*|_{10,}|(?:on|op|am|le|el|il|em) .{3,300}:)\s*$/im)[0]
    .split("\n")
    .filter((l) => !l.startsWith(">"))
    .join("\n");

/** Whom a mark is about: the address as it is (a service's reply+12@ is
 *  another than its reply+13@), and where its answers go when that is
 *  elsewhere (a form that mails for its visitors) */
function senderOf(e: { from_addr: string; reply_to?: string | null }): string {
  const from = addressIn(e.from_addr);
  const reply = addressIn(e.reply_to || "");
  return reply && reply !== from ? `${from} ${reply}` : from;
}
const isProved = (auth: unknown): boolean => /\bdmarc=pass\b/.test(String(auth || ""));

/** What the owner last did with this sender's email: spam, fine, or nothing.
 *  Fine for one that didn't prove its sender is fine for all; spam for one
 *  that didn't (anyone can write a name on it) only for others that don't. */
function markOf(sql: any, sender: string, proved: boolean): "spam" | "fine" | "" {
  sql.exec(MARK_SQL);
  const m = rows(sql, "SELECT spam FROM mail_mark WHERE sender = ? AND (proved = ? OR spam = ?) ORDER BY at DESC LIMIT 1", sender, proved ? 1 : 0, proved ? 0 : 1)[0];
  return m ? (m.spam ? "spam" : "fine") : "";
}

/** Why an email that just came in goes to spam, or "". Asked before it is in
 *  its thread and before its sender counts as someone we know. */
export function spamWhy(sql: any, e: InboundRow): string {
  // (nobody else knows the Message-ID of an email of ours)
  const refs = refsOf(e.more?.refs);
  if (refs.length && rows(sql, `SELECT 1 FROM email WHERE origin = 'sent' AND message_id IN ${IDS} LIMIT 1`, JSON.stringify(refs)).length) return "";
  const proved = isProved(e.auth) || !!e.contact;
  const mark = markOf(sql, senderOf(e), proved);
  if (mark) return mark === "spam" ? "You put this sender's email in spam before." : "";
  if (/\bdmarc=fail\b/.test(e.auth || "")) return "The sender may not be who it says: this email failed the check of the domain it names.";
  ensureOutreach(sql);
  const key = addressKey(addressIn(e.from_addr));
  const before = rows(sql, "SELECT source FROM mail_contact WHERE address = ?", key);
  const trusted = before.some((c) => c.source !== "mail" && c.source !== "legacy") || mailed(sql, key);
  if (proved && trusted) return "";
  const text = `${e.subject}\n${ownText(e.body)}`;
  const signs = SIGNS.filter((s) => s.is(text, e));
  return signs.reduce((n, s) => n + s.points, 0) >= SPAM_AT + (trusted || before.length ? 1 : 0) ? `It looks like spam: ${signs.map((s) => s.why).join(", ")}.` : "";
}

/** Did we ever mail them? (to, cc or bcc) */
function mailed(sql: any, key: string): boolean {
  const is = (a: string) => addressKey(a) === key;
  for (const d of mailDomains(key)) {
    const at = `@${d}`;
    const sent = rows(
      sql,
      `SELECT DISTINCT lower(e.to_addr) AS a, m.to_all, m.cc, m.bcc FROM email e LEFT JOIN email_more m ON m.id = e.id
       WHERE e.origin = 'sent' AND (instr(lower(e.to_addr), ?) > 0 OR instr(lower(coalesce(m.to_all, '') || coalesce(m.cc, '') || coalesce(m.bcc, '')), ?) > 0)`,
      at, at
    );
    if (sent.some((r) => is(String(r.a)) || [r.to_all, r.cc, r.bcc].some((l) => addresses(l).some(is)))) return true;
  }
  return false;
}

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

/** Move these emails. Into spam: the next ones of the newest one's sender
 *  follow (others in a conversation may have nothing to do with it); out of
 *  spam to the inbox or the archive: those of each sender do. How many there
 *  were. */
export function moveMail(sql: any, ids: string[], folder: MailFolder): number {
  if (!FOLDERS.includes(folder)) throw new Error("No such folder.");
  readyThreads(sql);
  sql.exec(MARK_SQL);
  const found = rows(
    sql,
    `SELECT e.id, e.from_addr, e.reply_to, e.auth, e.origin, e.created_at, m.folder, m.spam, m.thread FROM email e JOIN email_more m ON m.id = e.id
     WHERE e.copy_of IS NULL AND e.id IN ${IDS} ORDER BY e.created_at DESC, e.rowid DESC`,
    JSON.stringify(ids.slice(0, FOLDER_IDS))
  );
  const now = new Date().toISOString();
  const mark = (e: Record<string, any>, spam: 0 | 1) => {
    const sender = senderOf(e as { from_addr: string });
    if (sender) sql.exec("INSERT INTO mail_mark (sender, proved, spam, at) VALUES (?, ?, ?, ?) ON CONFLICT(sender, proved) DO UPDATE SET spam = excluded.spam, at = excluded.at", sender, isProved(e.auth) ? 1 : 0, spam, now);
  };
  let first = true;
  for (const e of found) {
    const was = e.folder ?? "inbox";
    const outside = e.origin === "external";
    if (was !== folder) sql.exec("UPDATE email_more SET folder = ?, changed = ? WHERE id = ?", folder === "inbox" ? null : folder, Date.now(), e.id);
    if (!outside) continue;
    if (folder === "spam") {
      if (first && was !== "spam") mark(e, 1);
      first = false;
      if (was !== "spam") sql.exec("UPDATE email_more SET spam = coalesce(spam, 'You put it here.') WHERE id = ?", e.id);
      sql.exec("UPDATE email SET needs_reply = 0 WHERE id = ?", e.id);
    } else if (folder !== "trash" && e.spam !== null) {
      // (also by way of the trash: it was spam until now)
      mark(e, 0);
      sql.exec("UPDATE email_more SET spam = NULL WHERE id = ?", e.id);
      if (isProved(e.auth)) recordContact(sql, String(e.from_addr), "mail", String(e.created_at));
      // A person wrote it, and nobody answered since: it waits for a reply again
      if (folder === "inbox") {
        sql.exec(
          `UPDATE email SET needs_reply = 1 WHERE id = ? AND person = 1 AND NOT EXISTS
           (SELECT 1 FROM email s JOIN email_more m ON m.id = s.id WHERE m.thread = ? AND s.origin = 'sent' AND s.created_at > email.created_at)`,
          e.id, e.thread
        );
      }
    }
  }
  return found.length;
}

/** These emails are read, or not. Ours never are unread. */
export function markSeen(sql: any, ids: string[], seen: boolean): number {
  readyThreads(sql);
  return rows(
    sql,
    `UPDATE email_more SET seen_at = ?, changed = ? WHERE id IN ${IDS} AND (seen_at IS NULL) = ? AND id IN (SELECT id FROM email WHERE origin IS NOT 'sent') RETURNING id`,
    seen ? new Date().toISOString() : null, Date.now(), JSON.stringify(ids.slice(0, FOLDER_IDS)), seen ? 1 : 0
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
  /** The newest email that is asked for itself (its folder, the words, the
   *  address), one from outside before one of ours */
  match: { id: string; from: string; folder: MailFolder };
}

/** The words of a search, each as it may be written (SQLite's lower() knows a
 *  to z only: a word as typed, all small, and with a capital) */
export const searchWords = (query?: string): string[][] =>
  String(query ?? "").split(/\s+/).filter(Boolean).slice(0, 8).map((w) => {
    const small = w.toLowerCase();
    return [w, small, small.slice(0, 1).toUpperCase() + small.slice(1)].map((v) => v.replace(/[A-Z]/g, (c) => c.toLowerCase()));
  });

/** The conversations with an email in this folder ("all": not spam and
 *  trash), the newest first. query: words that are all in one of its emails;
 *  address: only to or from this one of ours; before: a page's cursor. */
export function mailThreads(
  sql: any,
  o: { folder?: string; query?: string; address?: string; before?: string; limit?: number } = {}
): { threads: ThreadLine[]; cursor: string | null } {
  readyThreads(sql);
  const words = searchWords(o.query);
  const open = OPEN[o.folder ?? "inbox"];
  if (!open) throw new Error(`folder is one of ${Object.keys(OPEN).join(", ")}.`);
  const limit = Math.min(Math.max(Math.floor(Number(o.limit) || 25), 1), 100);
  const [, at, last] = /^([0-9TZ:.-]{10,30})\|([\w-]{1,64})$/.exec(o.before ?? "") ?? [];
  if (o.before && !at) throw new Error("before is the cursor of the page before.");
  const address = o.address ? addressIn(o.address) : "";
  // What is asked for, of one email
  const asked = `e.copy_of IS NULL AND ${open}
     ${words.map((w) => `AND (${w.map(() => "instr(lower(e.subject || ' ' || e.from_addr || ' ' || e.to_addr || ' ' || coalesce(m.cc, '') || ' ' || e.body), ?) > 0").join(" OR ")})`).join(" ")}
     ${address ? "AND (lower(CASE WHEN e.origin = 'sent' THEN e.from_addr ELSE e.to_addr END) = ? OR instr(lower(coalesce(m.to_all, '') || coalesce(m.cc, '')), ?) > 0)" : ""}`;
  const askedFor = [...words.flat(), ...(address ? [address, `"${address}"`] : [])];
  const found = rows(
    sql,
    `SELECT m.thread AS id, MAX(e.created_at) AS at FROM email e JOIN email_more m ON m.id = e.id
     WHERE ${asked}
     GROUP BY m.thread ${at ? "HAVING (MAX(e.created_at), m.thread) < (?, ?)" : ""} ORDER BY at DESC, id DESC LIMIT ?`,
    ...askedFor, ...(at ? [at, last] : []), limit + 1
  );
  const page = found.slice(0, limit);
  // (what of a conversation counts here: not the spam someone put in it)
  const here = ["spam", "trash"].includes(o.folder ?? "") ? OPEN[o.folder!] : OPEN.all;
  const threads = page.map((t): ThreadLine => {
    const mails = rows(sql, `SELECT e.id, e.subject, e.from_addr, e.to_addr, e.origin, m.folder, m.seen_at FROM email e JOIN email_more m ON m.id = e.id WHERE m.thread = ? AND e.copy_of IS NULL AND ${here} ORDER BY e.created_at, e.rowid`, t.id);
    const files = mails.length ? [...filesOf(sql, mails.slice(-100).map((e) => String(e.id))).values()].reduce((n, f) => n + f.length, 0) : 0;
    const lastIn = [...mails].reverse().find((e) => e.origin !== "sent") ?? mails[mails.length - 1];
    const match = rows(
      sql,
      `SELECT e.id, e.from_addr, m.folder FROM email e JOIN email_more m ON m.id = e.id WHERE m.thread = ? AND ${asked} ORDER BY e.origin IS 'sent', e.created_at DESC, e.rowid DESC LIMIT 1`,
      t.id, ...askedFor
    )[0];
    return {
      id: String(t.id),
      match: { id: String(match.id), from: String(match.from_addr), folder: match.folder ?? "inbox" },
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
  /** The text is longer than this */
  cut: boolean;
  files: MailFile[];
  at: string;
  unread: boolean;
  folder: MailFolder;
  /** Why it came in as spam */
  spam: string | null;
}

/** Characters of text in one answer */
const TEXT = { email: 200_000, thread: 1_000_000 } as const;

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
  // (the newest whole first, as far as the room goes)
  let room: number = TEXT.thread;
  for (const e of [...all].reverse()) {
    const body = String(e.body);
    e.text = body.slice(0, Math.max(0, Math.min(room, TEXT.email)));
    e.cut = e.text.length < body.length;
    room -= e.text.length;
  }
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
        text: e.text,
        cut: e.cut,
        files: files.get(String(e.id)) ?? [],
        at: String(e.created_at),
        unread: e.origin !== "sent" && !e.seen_at,
        folder: e.folder ?? "inbox",
        spam: e.spam ?? null
      };
    })
  };
}
