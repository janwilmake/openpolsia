// The company's mailbox for the AI (/mcp/latest, unreleased.ts): listMail's
// search, folders and whole conversations, and sortMail. Folders and threads
// are the mail app's own (mail-folders.ts; one company of ours for now); any
// company can search. What people outside wrote, also a name or a file's
// name, comes between the untrusted markers, as listMail has it (emailRead).
import type { ToolContext } from "../../mcp/tools/context";
import { markNoReply, wrapUntrusted } from "../../platform/cards";
import { MAILBOX_COMPANY, addressIn } from "./mail";
import { FOLDER_IDS, mailThread, mailThreads, markSeen, moveMail, searchWords, type MailFolder } from "./mail-folders";
import { blockForFounder, markSaidNo } from "./outreach";
import { emailRead } from "./quoted-mail";

export const LIST_FOLDERS = ["inbox", "sent", "archive", "spam", "trash", "all"] as const;
export const SORT_AS = ["noReply", "saidNo", "inbox", "archive", "spam", "trash", "read", "unread"] as const;

export interface MailSearch {
  query?: string;
  folder?: (typeof LIST_FOLDERS)[number];
  address?: string;
  thread?: string;
  cursor?: string;
}
const NO_FOLDERS = "This company's email has no folders or conversations yet: list it without folder, address, thread and cursor, or search it with query.";
/** Characters of one conversation: a tool's answer is cut at 200,000 (mcp-tools.ts RESULT_MAX) */
const ROOM = 150_000;

const rows = (sql: any, query: string, ...args: unknown[]) => [...sql.exec(query, ...args)] as Record<string, any>[];
const who = (list: string[]) => [...new Set(list.map((a) => addressIn(a)).filter(Boolean))];

/** What listMail answers for these; null: none of them is asked */
export function searchMail(ctx: ToolContext, a: MailSearch & { needsReply?: boolean }, limit: number, skip: number): Record<string, unknown> | null {
  if (![a.query?.trim(), a.folder, a.address, a.thread, a.cursor].some(Boolean)) return null;
  if (a.needsReply) return { error: "needsReply is a list of its own: ask it without query, folder, address, thread and cursor." };
  const mailbox = ctx.companySlug === MAILBOX_COMPANY;
  if (!mailbox) return a.folder || a.address || a.thread || a.cursor ? { error: NO_FOLDERS } : plainSearch(ctx, a.query!, limit, skip);
  if (a.thread) return conversation(ctx, a.thread.trim());
  if (skip) return { error: "The next page here: cursor, from the last answer, not skip." };
  if (a.address && !addressIn(a.address)) return { error: "address: one email address of the company." };
  let found;
  try {
    found = mailThreads(ctx.sql, { folder: a.folder ?? "all", query: a.query, address: a.address, before: a.cursor, limit });
  } catch (e) {
    return { error: String((e as Error)?.message || "That didn't work.").slice(0, 200) };
  }
  return {
    conversations: found.threads.map((t) => {
      const last = newest(ctx.sql, t.id, a.folder);
      return {
        // (never the conversation's own id, its first email's: that one may be
        // in another folder and from someone else, and sortMail goes by it)
        id: last.id,
        from: addressIn(String(last.from_addr)),
        subject: wrapUntrusted("subject of a conversation", t.subject.slice(0, 200)),
        people: who(t.people),
        newest: t.at,
        emails: t.count,
        ...(t.unread ? { unread: t.unread } : {}),
        ...(t.files ? { files: t.files } : {}),
        folder: t.folder
      };
    }),
    ...(found.cursor ? { cursor: found.cursor } : {})
  };
}

/** The email a line of the list stands for: the newest one from outside in
 *  what was listed, else the newest of ours */
const newest = (sql: any, thread: string, folder?: string) =>
  rows(
    sql,
    `SELECT e.id, e.from_addr FROM email e JOIN email_more m ON m.id = e.id
     WHERE m.thread = ? AND e.copy_of IS NULL AND ${folder === "spam" || folder === "trash" ? `m.folder = '${folder}'` : "m.folder IS NOT 'spam' AND m.folder IS NOT 'trash'"}
     ORDER BY e.origin IS 'sent', e.created_at DESC, e.rowid DESC LIMIT 1`,
    thread
  )[0];

/** Emails with all these words, the newest first */
function plainSearch(ctx: ToolContext, query: string, limit: number, skip: number) {
  const words = searchWords(query);
  const found = rows(
    ctx.sql,
    `SELECT * FROM email WHERE ${words.map((w) => `(${w.map(() => "instr(lower(subject || ' ' || from_addr || ' ' || to_addr || ' ' || body), ?) > 0").join(" OR ")})`).join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    ...words.flat(), Math.min(Math.max(Math.floor(limit) || 20, 1), 100), skip
  );
  return { emails: found.map((e) => emailRead(e, ctx.userEmail, false)) };
}

/** A conversation, oldest first; of a very long one the newest emails whole,
 *  of the others who and when */
function conversation(ctx: ToolContext, id: string): Record<string, unknown> {
  const t = mailThread(ctx.sql, id);
  if (!t) return { error: "No conversation with this id." };
  const all = Number(rows(ctx.sql, "SELECT COUNT(*) AS n FROM email e JOIN email_more m ON m.id = e.id WHERE m.thread = ? AND e.copy_of IS NULL", t.id)[0].n);
  let room = ROOM;
  const emails = [...t.mails].reverse().map((m) => {
    const files = m.files.map((f) => ({ path: f.path, size: f.size, name: m.out ? f.name : wrapUntrusted("the name of a file someone sent", f.name) }));
    const whole = {
      ...emailRead(rows(ctx.sql, "SELECT * FROM email WHERE id = ?", m.id)[0], ctx.userEmail, true),
      to: who(m.to),
      ...(m.cc.length ? { cc: who(m.cc) } : {}),
      ...(m.bcc.length ? { bcc: who(m.bcc) } : {}),
      ...(files.length ? { files } : {}),
      folder: m.folder,
      ...(m.unread ? { unread: true } : {}),
      ...(m.spam ? { spam: m.spam } : {})
    };
    // (as the answer writes it out, a little deeper: mcp-tools.ts)
    const size = JSON.stringify(whole, null, 4).length;
    if (size <= room) {
      room -= size;
      return whole;
    }
    return { id: m.id, from: addressIn(m.from), at: m.at, folder: m.folder, leftOut: "too long for this answer: listMail id has its text" };
  });
  return { emails: emails.reverse(), ...(all > t.mails.length ? { earlier: `${all - t.mails.length} older emails are not in this answer` } : {}) };
}

/** The emails a move or a mark is about: each one's conversation, as far as
 *  it is in the same folder. Into spam only the named ones (the rest may be
 *  someone else's). */
function meant(sql: any, ids: string[], alone: boolean): string[] {
  if (alone) return ids;
  return rows(
    sql,
    `SELECT DISTINCT m.id FROM email_more m JOIN email_more g ON g.thread = m.thread AND m.folder IS g.folder
     WHERE g.id IN (SELECT value FROM json_each(?)) LIMIT ?`,
    JSON.stringify(ids), FOLDER_IDS + 1
  ).map((r) => String(r.id));
}

/** sortMail */
export async function sortMail(ctx: ToolContext, { ids, as }: { ids: string[]; as: (typeof SORT_AS)[number] }): Promise<Record<string, unknown>> {
  const { sql } = ctx;
  const named = [...new Set(ids.map((i) => i.trim()).filter(Boolean))];
  if (!named.length) return { error: "ids: at least one email's id." };
  if (as === "noReply" || as === "saidNo") {
    const errors: string[] = [];
    let done = 0;
    for (const id of named) {
      const out = as === "noReply" ? markNoReply(sql, id) : markSaidNo(sql, id);
      if ("error" in out) {
        errors.push(`${id.slice(0, 64)}: ${out.error}`);
        continue;
      }
      if (as === "saidNo") {
        if (ctx.env) await blockForFounder(ctx.env, ctx.companyId, (out as { address: string }).address, "no");
        markNoReply(sql, id);
      }
      done++;
    }
    if (done) ctx.onDataChange?.("email");
    if (!done) return { error: errors.join("\n") };
    return { ok: true, emails: done, ...(errors.length ? { notDone: errors } : {}), ...(as === "saidNo" ? { note: "These people get no more email from the company or the founder's other companies, unless they write again." } : {}) };
  }
  if (ctx.companySlug !== MAILBOX_COMPANY) return { error: "This company's email has no folders yet: only noReply and saidNo work here." };
  const seen = as === "read" || as === "unread";
  mailThread(sql, named[0]); // (its tables are there from here on)
  if (as === "spam" && rows(sql, "SELECT 1 FROM email WHERE origin = 'sent' AND id IN (SELECT value FROM json_each(?)) LIMIT 1", JSON.stringify(named))[0]) {
    return { error: "One of these is an email the company sent. Give the id of the email that is spam." };
  }
  const all = meant(sql, named, as === "spam");
  if (all.length > FOLDER_IDS) return { error: `That is more than ${FOLDER_IDS} emails at once: give fewer ids.` };
  const n = seen ? markSeen(sql, all, as === "read") : moveMail(sql, all, as as MailFolder);
  if (!n && !seen) return { error: "No email with these ids." };
  ctx.onDataChange?.("email");
  return { ok: true, emails: n };
}
