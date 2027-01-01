// The files of the company's emails, for its mail app (mailbox.ts; one
// company of ours for now). An email that came in names its files; each is
// copied from Resend into the company's files (R2), at mail/<email id>/
// <number>.<extension>, in the company's object after the email is stored.
// What couldn't be copied then is tried again with the next email that
// comes in, or when it is opened. Once copied it
// is a company file like any other: deleted there, it stays deleted.
//
// All of it is a stranger's: the name is kept beside the path (a list of
// files shows no words of theirs), its type is what the extension says, and
// it only ever goes out as a download (files.ts download: no page).
import { docFiles } from "../files/doc-files";
import { FilesError, guessContentType, MB } from "../files/files";
import type { Env } from "../../platform/types";
import { resendHost } from "./app-email";
import { addDailyCount, decodeMimeWords, reserveDailyCount } from "./mail";

export const MAIL_FILES = {
  /** Of one email: more aren't kept (a mail program sends a handful) */
  perEmail: 50,
  /** The largest (an email to Resend is 40 MB at most) */
  bytes: 40 * MB,
  /** Copied as they arrive, a day: the rest when they are opened */
  perDay: 1000,
  bytesPerDay: 500 * MB,
  /** Earlier emails whose files failed, tried again with each new one */
  again: 3,
  /** Resend keeps an email 30 days */
  resendDays: 29,
  timeoutMs: 60_000
} as const;

/** A file as Resend names it in a received email */
export interface ReceivedFile {
  id: string;
  name: string;
  size: number;
  /** A picture in the text */
  inline?: boolean;
  /** What its formatted version calls it (mail-html.ts) */
  cid?: string;
}

const FILES_SQL = `CREATE TABLE IF NOT EXISTS email_file (
  email_id TEXT NOT NULL,
  n INTEGER NOT NULL, -- 1, 2, ...
  received_id TEXT, -- Resend's ids of the email and the file
  file_id TEXT,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  inline INTEGER NOT NULL DEFAULT 0,
  kept INTEGER NOT NULL DEFAULT 0, -- 1: it is (or was) in the company's files; 2: gone at Resend before that
  PRIMARY KEY (email_id, n)
)`;

const rows = (sql: any, query: string, ...args: unknown[]) => [...sql.exec(query, ...args)] as Record<string, any>[];

/** A file's name as its sender gave it, on one line: without what could make
 *  it read as another one (control and direction marks) or as a path */
export function fileName(v: unknown): string {
  // (no half of a character that takes two)
  const whole = (t: string) => t.replace(/\p{Surrogate}/gu, "");
  const s = whole(decodeMimeWords(String(v ?? "").slice(0, 2000)))
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "")
    .replace(/[/\\]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length <= 150) return s || "file";
  const end = /\.[A-Za-z0-9]{1,8}$/.exec(s)?.[0] ?? "";
  return whole(s.slice(0, 150 - end.length)) + end;
}

/** Where a file of an email is in the company's files */
export const mailFilePath = (emailId: string, n: number, name: string): string => `mail/${emailId}/${n}.${(/\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1] ?? "bin").toLowerCase()}`;

/** A content id as a page names it (cid:...), without its <> */
const cidOf = (v: unknown): string => (typeof v === "string" ? /^<?([!-;=?-~]{1,200})>?$/.exec(v)?.[1] ?? "" : "");

/** The files an inbound email says it has (inbound-mail.ts) */
export function receivedFiles(list: unknown): ReceivedFile[] {
  return (Array.isArray(list) ? list : [])
    .filter((a) => a && typeof a.id === "string" && /^[\w-]{1,100}$/.test(a.id))
    .slice(0, MAIL_FILES.perEmail)
    .map((a) => ({ id: a.id, name: fileName(a.filename), size: Number(a.size) > 0 ? Math.floor(Number(a.size)) : 0, ...(a.content_id && a.content_disposition !== "attachment" ? { inline: true } : {}), ...(cidOf(a.content_id) ? { cid: cidOf(a.content_id) } : {}) }));
}

/** Write down which files an email just stored has */
export function noteFiles(sql: any, emailId: string, receivedId: string, files: ReceivedFile[]): void {
  sql.exec(FILES_SQL);
  files.slice(0, MAIL_FILES.perEmail).forEach((f, i) =>
    sql.exec("INSERT INTO email_file (email_id, n, received_id, file_id, name, size, inline) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING", emailId, i + 1, receivedId, f.id, fileName(f.name), f.size, f.inline ? 1 : 0)
  );
}

/** The files of an email we sent, beside it like those of one that came in:
 *  what went out, whatever happens to the files it was made from. Never
 *  throws: the email is out. */
export async function keepSent(at: FilesAt, emailId: string, files: { name: string; data: Uint8Array }[]): Promise<void> {
  for (const [i, f] of files.entries()) {
    const name = fileName(f.name);
    try {
      at.sql.exec(FILES_SQL);
      await docFiles(at.env, at.companyId, { onSize: at.onSize }).put(mailFilePath(emailId, i + 1, name), f.data, { size: f.data.byteLength });
      at.sql.exec("INSERT INTO email_file (email_id, n, name, size, kept) VALUES (?, ?, ?, ?, 1) ON CONFLICT DO NOTHING", emailId, i + 1, name, f.data.byteLength);
    } catch (e) {
      console.error("a file of a sent email not kept:", why(e));
    }
  }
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

/** Forget the files of an email of ours that never went out (a plan taken back) */
export async function dropSent(at: FilesAt, emailId: string): Promise<void> {
  const files = docFiles(at.env, at.companyId, { onSize: at.onSize });
  const had = filesOf(at.sql, [emailId]).get(emailId) ?? [];
  at.sql.exec("DELETE FROM email_file WHERE email_id = ?", emailId);
  for (const f of had) await files.delete(f.path).catch((e) => console.error("a file of a cancelled email not removed:", why(e)));
}

/** Why a file wasn't copied, in words of ours: what else is thrown (a fetch's
 *  error) may hold the signed link, so only its name is logged */
class Why extends Error {}
const why = (e: unknown) => (e instanceof Why || e instanceof FilesError ? e.message : String((e as Error)?.name || "error")).slice(0, 200);

type Links = Map<string, { url: string; size: number }>;

/** Where Resend has the files of an email, by their id: links for an hour.
 *  One call for all of them: its rate limit is shared by all our mail (over
 *  it: once more, after the wait it asks for). null: it has the email no more. */
async function linksOf(at: FilesAt, receivedId: string): Promise<Links | null> {
  const ask = () =>
    fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(receivedId)}/attachments?limit=100`, {
      headers: { Authorization: `Bearer ${at.env.RESEND_API_KEY}` },
      signal: AbortSignal.timeout(MAIL_FILES.timeoutMs)
    });
  let res = await ask();
  if (res.status === 429) {
    await res.body?.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, Math.min(5, Number(res.headers.get("retry-after")) || 1) * 1000));
    res = await ask();
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Why(`Resend answered ${res.status}`);
  const list = ((await res.json()) as { data?: { id?: unknown; download_url?: unknown; size?: unknown }[] }).data;
  return new Map((Array.isArray(list) ? list : []).map((a) => [String(a?.id), { url: String(a?.download_url), size: Number(a?.size) || 0 }]));
}

const rowOf = (sql: any, emailId: string, n: number) => rows(sql, "SELECT * FROM email_file WHERE email_id = ? AND n = ?", emailId, n)[0];
/** kept: 1 copied, 2 Resend doesn't have it any more */
const mark = (sql: any, r: Record<string, any>, kept: 1 | 2, size = Number(r.size)) => sql.exec("UPDATE email_file SET kept = ?, size = ? WHERE email_id = ? AND n = ?", kept, size, r.email_id, r.n);

/** Being copied now (on arrival, and opened meanwhile): once */
const copying = new Map<string, Promise<void>>();

/** Copy one file into the company's files; throws when it can't be had now.
 *  The bytes stream through: none are held here. */
function copyFile(at: FilesAt, emailId: string, n: number, links: Links | null): Promise<void> {
  const key = `${at.companyId}/${emailId}/${n}`;
  const busy = copying.get(key);
  if (busy) return busy;
  const run = (async () => {
    // (as it is now: opened, or deleted again, since the list was read)
    const r = rowOf(at.sql, emailId, n);
    if (!r || r.kept) return;
    const a = links?.get(String(r.file_id));
    if (!a) return void mark(at.sql, r, 2);
    const link = URL.canParse(a.url) ? new URL(a.url) : null;
    // (never anywhere else, also not by a redirect)
    if (!link || !resendHost(link)) throw new Why("its link is on a host we don't know");
    const file = await fetch(link.href, { redirect: "manual", signal: AbortSignal.timeout(MAIL_FILES.timeoutMs) });
    const size = (file.headers.has("content-encoding") ? 0 : Number(file.headers.get("content-length"))) || a.size;
    if (!file.ok || size > MAIL_FILES.bytes) {
      await file.body?.cancel().catch(() => {});
      throw new Why(file.ok ? "it is too large" : `its link answered ${file.status}`);
    }
    await docFiles(at.env, at.companyId, { onSize: at.onSize }).put(mailFilePath(emailId, n, String(r.name)), size && file.body ? file.body : new Uint8Array(0), { size });
    mark(at.sql, r, 1, size);
  })().finally(() => copying.delete(key));
  copying.set(key, run);
  return run;
}

/** Copy the files of an email that just came in, and then of a few earlier
 *  ones that failed before (a restart, Resend busy), while Resend still has
 *  them. What doesn't fit in the day is copied when it is opened (mailFile).
 *  Never throws. */
export async function keepFiles(at: FilesAt, emailId: string): Promise<void> {
  try {
    const since = new Date(Date.now() - MAIL_FILES.resendDays * 86_400_000).toISOString();
    const emails = rows(
      at.sql,
      `SELECT DISTINCT f.email_id AS id, f.received_id FROM email_file f JOIN email e ON e.id = f.email_id
       WHERE f.kept = 0 AND (f.email_id = ? OR e.created_at > ?) ORDER BY f.email_id = ? DESC, e.created_at LIMIT ?`,
      emailId, since, emailId, 1 + MAIL_FILES.again
    );
    for (const e of emails) {
      try {
        const links = await linksOf(at, String(e.received_id));
        for (const f of rows(at.sql, "SELECT n, size FROM email_file WHERE email_id = ? AND kept = 0 ORDER BY n", e.id)) {
          if (!reserveDailyCount(at.sql, "mail_file", MAIL_FILES.perDay) || addDailyCount(at.sql, "mail_file_kb", Math.ceil(Number(f.size) / 1024)) > MAIL_FILES.bytesPerDay / 1024) {
            return console.log("mail files: today's are used up, the rest when opened");
          }
          await copyFile(at, String(e.id), Number(f.n), links).catch((err) => console.error("a file of an email not copied yet:", why(err)));
        }
      } catch (err) {
        console.error("files of an email not copied yet:", why(err));
      }
    }
  } catch (err) {
    console.error("files of emails not copied:", why(err));
  }
}

/** One file of an email, in the company's files when this answers */
export async function mailFile(at: FilesAt, emailId: string, n: number): Promise<MailFile | { error: string; status: number }> {
  at.sql.exec(FILES_SQL);
  let r = rowOf(at.sql, emailId, n);
  if (!r) return { error: "This email has no such file.", status: 404 };
  if (!r.kept) {
    try {
      await copyFile(at, emailId, n, await linksOf(at, String(r.received_id)));
    } catch (e) {
      console.error("a file of an email not copied:", why(e));
      return { error: "This file can't be had right now. Try again in a minute.", status: 503 };
    }
    r = rowOf(at.sql, emailId, n);
  }
  return r?.kept === 1 ? shown(r) : { error: "This file couldn't be kept, and the mail service doesn't have it any more.", status: 404 };
}
