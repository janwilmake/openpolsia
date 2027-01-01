// The files of the company's emails, for its mail app (mailbox.ts; one
// company of ours for now). An email that came in names its files; each is
// copied from Resend into the company's files (R2), at mail/<email id>/
// <number>.<extension>, in the company's object after the email is stored.
// What couldn't be copied then is copied when it is opened. Once copied it
// is a company file like any other: deleted there, it stays deleted.
//
// All of it is a stranger's: the name is kept beside the path (a list of
// files shows no words of theirs), its type is what the extension says, and
// it only ever goes out as a download (files.ts download: no page).
import { docFiles } from "../files/doc-files";
import { guessContentType, MB } from "../files/files";
import type { Env } from "../../platform/types";
import { resendHost } from "./app-email";
import { decodeMimeWords, reserveDailyCount } from "./mail";

export const MAIL_FILES = {
  /** Of one email: more aren't kept (a mail program sends a handful) */
  perEmail: 50,
  /** The largest (an email to Resend is 40 MB at most) */
  bytes: 40 * MB,
  /** Copied as they arrive, a day: the rest when they are opened */
  perDay: 1000,
  timeoutMs: 60_000
} as const;

/** A file as Resend names it in a received email */
export interface ReceivedFile {
  id: string;
  name: string;
  size: number;
  /** A picture in the text */
  inline?: boolean;
}

const FILES_SQL = `CREATE TABLE IF NOT EXISTS email_file (
  email_id TEXT NOT NULL,
  n INTEGER NOT NULL, -- 1, 2, ...
  received_id TEXT, -- Resend's ids of the email and the file
  file_id TEXT,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  inline INTEGER NOT NULL DEFAULT 0,
  kept INTEGER NOT NULL DEFAULT 0, -- 1: it is (or was) in the company's files
  PRIMARY KEY (email_id, n)
)`;

const rows = (sql: any, query: string, ...args: unknown[]) => [...sql.exec(query, ...args)] as Record<string, any>[];

/** A file's name as its sender gave it, on one line: without what could make
 *  it read as another one (control and direction marks) or as a path */
export function fileName(v: unknown): string {
  const s = decodeMimeWords(String(v ?? "").slice(0, 2000))
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "")
    .replace(/[/\\]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length <= 150) return s || "file";
  const end = /\.[A-Za-z0-9]{1,8}$/.exec(s)?.[0] ?? "";
  // (no half of a character that takes two)
  return s.slice(0, 150 - end.length).replace(/[\ud800-\udbff]$/, "") + end;
}

/** Where a file of an email is in the company's files */
export const mailFilePath = (emailId: string, n: number, name: string): string => `mail/${emailId}/${n}.${(/\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1] ?? "bin").toLowerCase()}`;

/** The files an inbound email says it has (inbound-mail.ts) */
export function receivedFiles(list: unknown): ReceivedFile[] {
  return (Array.isArray(list) ? list : [])
    .filter((a) => a && typeof a.id === "string" && /^[\w-]{1,100}$/.test(a.id))
    .slice(0, MAIL_FILES.perEmail)
    .map((a) => ({ id: a.id, name: fileName(a.filename), size: Number(a.size) > 0 ? Math.floor(Number(a.size)) : 0, ...(a.content_id && a.content_disposition !== "attachment" ? { inline: true } : {}) }));
}

/** Write down which files an email just stored has */
export function noteFiles(sql: any, emailId: string, receivedId: string, files: ReceivedFile[]): void {
  sql.exec(FILES_SQL);
  files.slice(0, MAIL_FILES.perEmail).forEach((f, i) =>
    sql.exec("INSERT INTO email_file (email_id, n, received_id, file_id, name, size, inline) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING", emailId, i + 1, receivedId, f.id, fileName(f.name), f.size, f.inline ? 1 : 0)
  );
}

export interface MailFile {
  n: number;
  name: string;
  path: string;
  size: number;
  type: string;
  inline?: true;
}
const shown = (r: Record<string, any>): MailFile => {
  const path = mailFilePath(String(r.email_id), Number(r.n), String(r.name));
  return { n: Number(r.n), name: String(r.name), path, size: Number(r.size), type: guessContentType(path), ...(r.inline ? { inline: true as const } : {}) };
};

/** The files of these emails (at most a page of them), by the email's id */
export function filesOf(sql: any, ids: string[]): Map<string, MailFile[]> {
  const out = new Map<string, MailFile[]>();
  sql.exec(FILES_SQL);
  if (ids.length) for (const r of rows(sql, `SELECT * FROM email_file WHERE email_id IN (${ids.map(() => "?").join(", ")}) ORDER BY email_id, n`, ...ids)) out.set(String(r.email_id), [...(out.get(String(r.email_id)) ?? []), shown(r)]);
  return out;
}

export interface FilesAt {
  env: Pick<Env, "DB" | "FILES" | "COMPANY_DO" | "RESEND_API_KEY">;
  companyId: string;
  sql: any;
  onSize?: (delta: number) => void;
}

/** Copy one file from Resend into the company's files; throws when it can't
 *  be had now. The bytes stream through: none are held here. */
async function copyFile(at: FilesAt, r: Record<string, any>): Promise<void> {
  const res = await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(String(r.received_id))}/attachments/${encodeURIComponent(String(r.file_id))}`, {
    headers: { Authorization: `Bearer ${at.env.RESEND_API_KEY}` },
    signal: AbortSignal.timeout(MAIL_FILES.timeoutMs)
  });
  if (!res.ok) throw new Error(`Resend answered ${res.status}`);
  const a = (await res.json()) as { download_url?: unknown; size?: unknown };
  const link = new URL(String(a.download_url));
  // (never anywhere else, also not by a redirect)
  if (!resendHost(link)) throw new Error("its link is on a host we don't know");
  const file = await fetch(link.href, { redirect: "manual", signal: AbortSignal.timeout(MAIL_FILES.timeoutMs) });
  const size = (file.headers.has("content-encoding") ? 0 : Number(file.headers.get("content-length"))) || Number(a.size) || Number(r.size);
  if (!file.ok || !file.body || !(size > 0) || size > MAIL_FILES.bytes) {
    await file.body?.cancel().catch(() => {});
    throw new Error(!file.ok ? `its link answered ${file.status}` : "it is empty or too large");
  }
  await docFiles(at.env, at.companyId, { onSize: at.onSize }).put(mailFilePath(String(r.email_id), Number(r.n), String(r.name)), file.body, { size });
  at.sql.exec("UPDATE email_file SET kept = 1, size = ? WHERE email_id = ? AND n = ?", size, r.email_id, r.n);
}

/** Copy an email's files, one after another. Never throws: what fails is
 *  copied when it is opened (mailFile). */
export async function keepFiles(at: FilesAt, emailId: string): Promise<void> {
  for (const r of rows(at.sql, "SELECT * FROM email_file WHERE email_id = ? AND kept = 0 ORDER BY n", emailId)) {
    if (!reserveDailyCount(at.sql, "mail_file", MAIL_FILES.perDay)) return console.log("mail files: today's are used up, the rest when opened");
    try {
      await copyFile(at, r);
    } catch (e) {
      console.error("a file of an email not copied yet", String((e as Error)?.message || e).slice(0, 200));
    }
  }
}

/** One file of an email, in the company's files when this answers */
export async function mailFile(at: FilesAt, emailId: string, n: number): Promise<MailFile | { error: string; status: number }> {
  at.sql.exec(FILES_SQL);
  const r = rows(at.sql, "SELECT * FROM email_file WHERE email_id = ? AND n = ?", emailId, n)[0];
  if (!r) return { error: "This email has no such file.", status: 404 };
  if (r.kept) return shown(r);
  try {
    await copyFile(at, r);
  } catch (e) {
    console.error("a file of an email not copied", String((e as Error)?.message || e).slice(0, 200));
    return { error: "This file can't be had right now. Try again in a minute.", status: 503 };
  }
  return shown(rows(at.sql, "SELECT * FROM email_file WHERE email_id = ? AND n = ?", emailId, n)[0]);
}
