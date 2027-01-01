// The company's inbox as a mail app shows it, in the company's object, loaded
// behind late(): an email that came in is stored here (company-do.ts POST
// /emails), and what a mail app needs to know of each email beside it
// (`email` itself stays as the tools read it). For now only for one company
// of ours (mail.ts MAILBOX_COMPANY): no other has the table.
//
// A thread: an email belongs to the one of the email it answers, by the
// Message-IDs in its In-Reply-To and References; the company's own by the
// email it was sent as an answer to. Without those (an email from before
// this was kept, a mail program that leaves them out) an answer ("Re: ...")
// belongs to the last email with that subject to or from the same person.
// Else it starts one. The thread's id is its first email's. Anyone who knows
// a Message-ID can put an email in its thread, as in every mail program: each
// email shows its own sender, and who may be mailed doesn't look at threads.
import { addressIn } from "./mail";
import { outreachInbound, recordContact, type OutreachSuppressReason } from "./outreach";
import { keepHtml } from "./mail-html";
import { noteFiles, type ReceivedFile } from "./mail-files";
import { topicOf } from "./quoted-mail";
import { arrived, spamWhy } from "./mail-folders";

const MORE_SQL = `CREATE TABLE IF NOT EXISTS email_more (
  id TEXT PRIMARY KEY, -- the email's
  thread TEXT NOT NULL,
  refs TEXT, -- the Message-IDs it answers, oldest first
  resend_id TEXT, -- of one we sent
  to_all TEXT, -- JSON: every address it went to
  cc TEXT, -- JSON
  bcc TEXT, -- JSON: of one we sent
  folder TEXT, -- archive, spam or trash; NULL: the inbox, or Sent (mail-folders.ts)
  seen_at TEXT, -- read by the owner; one we sent: NULL
  spam TEXT, -- why it came in as spam
  changed INTEGER, -- when its folder or seen_at last did
  send_at TEXT -- one of ours that was planned: when it goes out
);
CREATE INDEX IF NOT EXISTS email_more_thread ON email_more (thread);
CREATE INDEX IF NOT EXISTS email_more_resend ON email_more (resend_id) WHERE resend_id IS NOT NULL;`;

/** What is known of an email beside its row in `email` */
export interface MailMore {
  /** Its In-Reply-To and References, as sent */
  refs?: string;
  toAll?: string[];
  cc?: string[];
  bcc?: string[];
  resendId?: string;
  /** Ours: the id of the email it answers */
  answers?: string;
  /** The files it came with (mail-files.ts) */
  files?: ReceivedFile[];
  /** Its formatted version (mail-html.ts) */
  html?: string;
  /** Ours: when it goes out, later than now */
  sendAt?: string;
}

/** Message-IDs kept of one email: a thread's first and its last ones */
const REFS_MAX = 20;
const LIST_MAX = 100;
/** How far back an answer without Message-IDs finds its thread */
const TOPIC_DAYS = 180;
// (printable ASCII: they go out again in our headers)
const MESSAGE_ID = /^<[!-;=?-~]{1,250}>$/;
/** And their length together */
const REFS_CHARS = 2000;

/** A Message-ID as we keep and send it, or null */
export const messageIdOf = (v: unknown): string | null => (typeof v === "string" && MESSAGE_ID.test(v) ? v : null);

/** The Message-IDs in a header, each once, in its order: of too many, the
 *  first and the last ones */
export function refsOf(header: unknown): string[] {
  const all = [...new Set(String(header || "").slice(0, 20_000).match(/<[!-;=?-~]{1,250}>/g) ?? [])];
  let from = Math.max(1, all.length - REFS_MAX + 1);
  while (from < all.length - 1 && [all[0], ...all.slice(from)].join(" ").length > REFS_CHARS) from++;
  return [...all.slice(0, 1), ...all.slice(from)];
}

const rows = (sql: any, query: string, ...args: unknown[]) => [...sql.exec(query, ...args)] as Record<string, any>[];

interface MailRow {
  id: string;
  subject: string;
  from_addr: string;
  to_addr: string;
  reply_to: string | null;
  origin: string | null;
  created_at: string;
}

function threadOf(sql: any, e: MailRow, refs: string[], answers?: string): string {
  const answered = answers ? rows(sql, "SELECT thread FROM email_more WHERE id = ?", answers)[0] : undefined;
  if (answered) return String(answered.thread);
  // (the last one it names is the one it answers)
  for (const ref of [...refs].reverse()) {
    const r = rows(sql, "SELECT m.thread FROM email e JOIN email_more m ON m.id = e.id WHERE e.message_id = ? ORDER BY e.created_at LIMIT 1", ref)[0];
    if (r) return String(r.thread);
  }
  const { topic, answer } = topicOf(e.subject);
  const who = (e.origin === "sent" ? e.to_addr : e.reply_to || e.from_addr).toLowerCase();
  // (an address of ours is in every email: who uses it as theirs is nobody we wrote with)
  const domain = (a: string) => a.slice(a.lastIndexOf("@") + 1);
  if (!answer || !topic || !who || domain(who) === domain((e.origin === "sent" ? e.from_addr : e.to_addr).toLowerCase())) return e.id;
  const since = new Date(Date.parse(e.created_at) - TOPIC_DAYS * 86_400_000).toISOString();
  const near = rows(
    sql,
    `SELECT e.subject, m.thread FROM email e JOIN email_more m ON m.id = e.id
     WHERE e.created_at >= ? AND e.created_at <= ? AND ? IN (lower(e.from_addr), lower(e.to_addr), lower(e.reply_to)) ORDER BY e.created_at DESC LIMIT 500`,
    since,
    e.created_at,
    who
  ).find((r) => topicOf(r.subject).topic === topic);
  return near ? String(near.thread) : e.id;
}

const list = (v?: string[]) => (v?.length ? JSON.stringify(v.slice(0, LIST_MAX)) : null);

function put(sql: any, e: MailRow, m: MailMore): void {
  const refs = m.answers ? answering(sql, m.answers) : refsOf(m.refs);
  sql.exec(
    "INSERT INTO email_more (id, thread, refs, resend_id, to_all, cc, bcc, send_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
    e.id,
    threadOf(sql, e, refs, m.answers),
    refs.join(" ") || null,
    m.resendId || null,
    list(m.toAll),
    list(m.cc),
    list(m.bcc),
    m.sendAt || null
  );
}

const MAIL_ROWS = "SELECT id, subject, from_addr, to_addr, reply_to, origin, created_at FROM email WHERE copy_of IS NULL";

const hasThreads = (sql: any) => {
  const made = rows(sql, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'email_more'")[0];
  // (a table from before we sent to several, or kept folders)
  const has = (c: string) => new RegExp(`\\b${c}\\b`).test(String(made.sql));
  if (made && !has("bcc")) sql.exec("ALTER TABLE email_more ADD COLUMN bcc TEXT");
  if (made && !has("folder")) {
    for (const c of ["folder TEXT", "seen_at TEXT", "spam TEXT", "changed INTEGER"]) sql.exec(`ALTER TABLE email_more ADD COLUMN ${c}`);
    sql.exec("UPDATE email_more SET seen_at = ?", new Date().toISOString());
  }
  if (made && !has("send_at")) sql.exec("ALTER TABLE email_more ADD COLUMN send_at TEXT");
  return !!made;
};

/** The table, and the first time every email there is in its thread, oldest
 *  first (`but`: one that is put in after). Copies of a colleague's own
 *  mailbox (copied-mail.ts) aren't the company's mail: in none. */
export function readyThreads(sql: any, but = ""): void {
  if (hasThreads(sql)) return;
  sql.exec(MORE_SQL);
  for (const e of rows(sql, `${MAIL_ROWS} ORDER BY created_at, rowid`)) {
    if (e.id === but) continue;
    // (one that can't be: a thread of its own, readMail)
    try {
      put(sql, e as MailRow, {});
      // (what was there before the mail app isn't new)
      sql.exec("UPDATE email_more SET seen_at = ? WHERE id = ?", new Date().toISOString(), e.id);
    } catch (err) {
      console.error("email not put in a thread", String(err).slice(0, 200));
    }
  }
}

/** An email just stored: its thread, and what is known of it */
export function threadMail(sql: any, id: string, more: MailMore): void {
  readyThreads(sql, id);
  const e = rows(sql, `${MAIL_ROWS} AND id = ?`, id)[0];
  if (e) put(sql, e as MailRow, more);
}

/** The Message-IDs an answer to this email names: what that one named, and its own */
function answering(sql: any, emailId: string): string[] {
  const e = rows(sql, "SELECT e.message_id, m.refs FROM email e LEFT JOIN email_more m ON m.id = e.id WHERE e.id = ?", emailId)[0];
  const own = messageIdOf(e?.message_id);
  return own ? refsOf(`${e!.refs || ""} ${own}`) : [];
}

/** The headers that keep an answer in its thread in the other's mail
 *  program; none when the email came without a Message-ID */
export function answerHeaders(sql: any, emailId: string): Record<string, string> {
  readyThreads(sql);
  const refs = answering(sql, emailId);
  return refs.length ? { "In-Reply-To": refs[refs.length - 1], References: refs.join(" ") } : {};
}

/** Resend says which Message-ID an email of ours went out with (its
 *  webhook, app-mail.ts): what answers it names that */
export function sentMessageId(sql: any, resendId: string, messageId: unknown): void {
  const own = messageIdOf(messageId);
  // (no table: nothing was kept, or the company is deleted)
  if (!own || !hasThreads(sql)) return;
  sql.exec("UPDATE email SET message_id = ? WHERE message_id IS NULL AND id IN (SELECT id FROM email_more WHERE resend_id = ?)", own, resendId);
}

/** An email that came in, as inbound-mail.ts hands it over */
export interface InboundRow {
  subject: string;
  body: string;
  from_addr: string;
  to_addr: string;
  reply_to?: string;
  origin?: string;
  /** An email from a customer that a person wrote (not automated) */
  needs_reply?: boolean;
  /** What the receiving server said (inbound-mail.ts authSummary) */
  auth?: string;
  /** The authenticated From of a person (fromAuthenticated) */
  contact?: string;
  /** A copy of someone's own mailbox (inbound-mail.ts copiedFrom) */
  copy?: { of?: unknown; sent?: unknown };
  message_id?: string;
  /** Resend's id of it: a second try of the same email
   *  (inbound-mail.ts) finds it by this and stores nothing */
  received_id?: string;
  /** For a company with a mail app only */
  more?: MailMore;
}

/** (a filter that fails: the inbox) */
function spamOr(sql: any, e: InboundRow): string {
  try {
    return spamWhy(sql, e);
  } catch (err) {
    console.error("an email not checked for spam", String(err).slice(0, 200));
    return "";
  }
}

/** Store an inbound email (POST /emails); block: the address that asked
 *  clearly not to be mailed, heard: the person who wrote, as proved, files:
 *  it has files to copy (mail-files.ts keepFiles). */
export function storeInbound(
  sql: any,
  body: InboundRow
): { answer: { id: string; before?: true; copy?: { of: string; sent: boolean } }; block?: { address: string; reason: OutreachSuppressReason }; heard?: string; files?: true } {
  const before = body.received_id && rows(sql, "SELECT id FROM email WHERE received_id = ?", body.received_id)[0];
  if (before) return { answer: { id: String(before.id), before: true } };
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const copyAddr = typeof body.copy?.of === "string" ? addressIn(body.copy.of) : "";
  const copy = copyAddr ? { of: copyAddr, sent: body.copy?.sent === true } : null;
  sql.exec(
    "INSERT INTO email (id, subject, body, from_addr, to_addr, reply_to, origin, needs_reply, created_at, auth, person, copy_of, message_id, received_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id, body.subject, body.body, body.from_addr, body.to_addr, body.reply_to || null,
    // sent | founder | member (a colleague: internal, still untrusted
    // text for the AI) | external (from outside: untrusted for the AI)
    ["sent", "founder", "member", "external"].includes(body.origin || "") ? body.origin : "external",
    body.needs_reply ? 1 : 0,
    now,
    typeof body.auth === "string" ? body.auth.slice(0, 200) : null,
    // A person wrote it (not automated, not the founder): kept when needs_reply changes
    body.needs_reply ? 1 : 0,
    copy?.of || null,
    messageIdOf(body.message_id),
    body.received_id || null
  );
  let files: { files?: true } = {};
  let spam = "";
  if (body.more) {
    try {
      readyThreads(sql, id);
      if (body.origin === "external" && !copy) spam = spamOr(sql, body);
      threadMail(sql, id, body.more);
      arrived(sql, id, spam);
    } catch (e) {
      console.error("email not put in a thread", String(e).slice(0, 200));
      // (a thread of its own: in a folder all the same)
      try {
        sql.exec("INSERT INTO email_more (id, thread, folder, spam) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING", id, id, spam ? "spam" : null, spam || null);
      } catch {}
    }
  }
  if (body.more?.html) {
    try {
      keepHtml(sql, id, body.more.html, body.more.files);
    } catch (e) {
      console.error("an email's formatted version not kept", String(e).slice(0, 200));
    }
  }
  if (body.more?.files?.length && body.received_id) {
    try {
      noteFiles(sql, id, body.received_id, body.more.files);
      files = { files: true };
    } catch (e) {
      console.error("files of an email not noted", String(e).slice(0, 200));
    }
  }
  const answer = { id, ...(copy ? { copy } : {}) };
  // A copy sent from the mailbox is the team's own mail to someone: no
  // contact, no answer to earlier outreach email
  if (body.origin !== "external" || copy?.sent) return { answer, ...files };
  const contact = typeof body.contact === "string" ? body.contact : "";
  let block;
  try {
    // A person who wrote, as the receiving server proved: known (outreach.ts)
    // (not by spam: when the owner takes it out of there, moveMail)
    if (contact && !spam) recordContact(sql, contact, "mail", now);
    // A clear stop blocks that address for the company and the
    // founder; a reply to earlier outreach email is tagged
    block = outreachInbound(sql, { id, from_addr: body.from_addr, subject: body.subject, body: body.body, needs_reply: !!body.needs_reply }, !!contact).block;
  } catch (e) {
    console.error("outreach reply check failed", String(e).slice(0, 200));
  }
  return { answer, ...files, ...(block ? { block } : {}), ...(contact && !spam ? { heard: contact } : {}) };
}
