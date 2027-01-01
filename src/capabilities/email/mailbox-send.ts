// The mail app's Send (env.COMPANY sendMail, app-company-run.ts, which
// decides who may: the signed-in owner, never an AI). The app's id of the
// email is the one it is stored under and, with what is in it, its key at
// Resend: pressing Send twice sends it once.
//
// A try is written down before it goes out, and forgotten once we know. While
// we don't (no answer, a restart), every answer says `unsure`, and the id only
// takes the same email again, as long as Resend keeps the key.
import { MAIL_OUT, postCompanyEmail } from "./company-send";
import { filesPrefix } from "../files/doc-files";
import { filesOf, keepSent, mailFile, type FilesAt } from "./mail-files";
import { answerHeaders } from "./mailbox";
import { CARD_TABLE_SQL } from "../../platform/cards";
import { sha256Hex } from "../../platform/encode";
import { shortHash, type MailSender } from "./mail";

type Out = { ok: true; data: { sent: true; id: string; note?: string; already?: true } } | { error: string; status: number; unsure?: true };
const no = (error: string, status = 400): Out => ({ error, status });
const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.length <= max ? v : null);
const ID = /^[\w-]{1,64}$/;

const TRY_SQL = `CREATE TABLE IF NOT EXISTS email_try (
  id TEXT PRIMARY KEY, -- the email's
  made TEXT NOT NULL, -- a hash of what is in it
  headers TEXT NOT NULL, -- JSON: what it names as answered, the same each time
  at INTEGER NOT NULL
)`;
/** Resend keeps a key 24 hours */
const AGAIN_MS = 23 * 3600_000;
const TRY_DAYS = 30;

/** Being sent now, in this object */
const sending = new Set<string>();

/** mail: { id, to: [], cc?: [], bcc?: [], subject, body, from?, answers? (the
 *  id of the email it answers), files?: [{ name, data } | { email, n }] (a
 *  new one, or a file of an email we have) } */
export async function sendFromMailApp(sender: MailSender & { companyId: string }, at: FilesAt, input: unknown): Promise<Out> {
  const m = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const list = (v: unknown): string[] | null => (v === undefined || v === null ? [] : Array.isArray(v) && v.length <= MAIL_OUT.people && v.every((a) => typeof a === "string") ? v : null);
  const id = text(m.id, 64);
  const [to, cc, bcc] = [list(m.to), list(m.cc), list(m.bcc)];
  const subject = text(m.subject, 500)?.replace(/[\r\n]+/g, " ").trim();
  const body = text(m.body, 200_000);
  const given = (m.files ?? []) as Record<string, unknown>[];
  if (!id || !ID.test(id)) return no("sendMail(mail): id is the app's own id of this email (letters, digits, - and _).");
  if (!to || !cc || !bcc) return no(`sendMail(mail): to, cc and bcc are lists of addresses, at most ${MAIL_OUT.people} together.`);
  if (!subject || !body?.trim()) return no("sendMail(mail): a subject (at most 500 characters) and a text are needed.");
  if (!Array.isArray(given) || given.length > MAIL_OUT.files) return no(`sendMail(mail): files is a list of at most ${MAIL_OUT.files}.`);
  const answers = m.answers === undefined || m.answers === null ? undefined : text(m.answers, 64) ?? "";
  const known = (x: string) => [...at.sql.exec("SELECT origin FROM email WHERE id = ? AND copy_of IS NULL", x)][0] as { origin: string } | undefined;
  if (answers !== undefined && !known(answers)) return no("The email this answers isn't here any more.", 404);
  const key = `${at.companyId}/${id}`;
  if (sending.has(key)) return { error: "This email is being sent.", status: 409, unsure: true };
  sending.add(key);
  const { sql } = at;
  sql.exec(TRY_SQL);
  sql.exec(CARD_TABLE_SQL);
  sql.exec("DELETE FROM email_try WHERE at < ?", Date.now() - TRY_DAYS * 86_400_000);
  const tried = () => [...sql.exec("SELECT made, headers, at FROM email_try WHERE id = ?", id)][0] as { made: string; headers: string; at: number } | undefined;
  /** It is out: the answered email waits for nothing any more, also not for a drafted reply */
  const finish = async (files: NewFile[]) => {
    if (answers) {
      sql.exec("UPDATE email SET needs_reply = 0 WHERE id = ?", answers);
      sql.exec(`UPDATE card SET status = 'rejected', decided_at = ?, result = 'Answered in the mail app' WHERE status = 'pending' AND ${REPLY_TO}`, new Date().toISOString(), answers);
    }
    await keepSent(at, id, files);
    sql.exec("DELETE FROM email_try WHERE id = ?", id);
  };
  const send = async (): Promise<Out> => {
    const before = known(id);
    if (before && before.origin !== "sent") return no("Another email has this id.", 409);
    if (before) {
      // (stored, then a restart: the rest of it)
      const files = given.length && !filesOf(sql, [id]).has(id) ? await newFiles(at, given) : [];
      await finish("error" in files ? [] : files);
      return { ok: true, data: { sent: true, id, already: true } };
    }
    if ([...sql.exec("SELECT 1 FROM card WHERE id = ?", id)].length) return no("This reply waits in Approvals: send or reject it there.", 409);
    if (answers && [...sql.exec(`SELECT 1 FROM card WHERE status = 'sending' AND ${REPLY_TO}`, answers)].length) return no("A drafted reply to this email is being sent from Approvals.", 409);
    const files = await newFiles(at, given);
    if ("error" in files) return files;
    const from = typeof m.from === "string" ? m.from.slice(0, 254) : "";
    // (as a reply card's, cards.ts: changed after a clear no, it is another email to Resend)
    const made = await shortHash(JSON.stringify([to, cc, bcc, subject, body, from, answers ?? "", await Promise.all(files.map(async (f) => [f.name, await sha256Hex(f.data as Uint8Array<ArrayBuffer>)]))]));
    const earlier = tried();
    if (earlier && earlier.made !== made) return no("It isn't clear whether this email went out, so it can't change now. Send it again as it was, or check with the person first.", 409);
    if (earlier && Date.now() - earlier.at > AGAIN_MS) return no("This was tried too long ago to try again safely. Check with the person whether it arrived.", 409);
    const headers = earlier ? earlier.headers : JSON.stringify(answers ? answerHeaders(sql, answers) : {});
    if (!earlier) sql.exec("INSERT INTO email_try (id, made, headers, at) VALUES (?, ?, ?, ?)", id, made, headers, Date.now());
    const out = await postCompanyEmail(
      sender,
      { to, cc, bcc, subject, body, ...(from ? { from } : {}), files },
      { idempotencyKey: `mail-${id}-${made}`, emailId: id, headers: JSON.parse(headers), ...(answers ? { inReplyToEmailId: answers } : {}) }
    );
    if ("error" in out) {
      // (a no to a second try says nothing about the first)
      if (!earlier && !out.unsure) sql.exec("DELETE FROM email_try WHERE id = ?", id);
      return no(out.details ? `${out.error}: ${out.details}` : out.error, out.unsure ? 502 : 422);
    }
    await finish(files);
    return { ok: true, data: { sent: true, id, ...(out.note ? { note: out.note } : {}) } };
  };
  try {
    const out = await send();
    return "error" in out && tried() ? { ...out, unsure: true } : out;
  } finally {
    sending.delete(key);
  }
}

/** A card that drafts a reply to this email */
const REPLY_TO = "kind = 'email_reply' AND CASE WHEN json_valid(payload) THEN payload ->> '$.inReplyToEmailId' END = ?";

type NewFile = { name: string; data: Uint8Array };

/** The files to send, in memory: at most MAIL_OUT.bytes together */
async function newFiles(at: FilesAt, given: Record<string, unknown>[]): Promise<NewFile[] | { error: string; status: number }> {
  const files: NewFile[] = [];
  let left: number = MAIL_OUT.bytes;
  const tooMuch = { error: `The files of one email can be at most ${MAIL_OUT.bytes / 1024 / 1024} MB together.`, status: 413 };
  for (const f of given) {
    let data: Uint8Array | null = null;
    let name = String(f?.name ?? "");
    if (typeof f?.email === "string") {
      const kept = await mailFile(at, f.email, Number(f.n));
      if ("error" in kept) return kept;
      name = kept.name;
      const o = await at.env.FILES?.get(filesPrefix(at.companyId) + kept.path);
      if (!o) return { error: `${name} was deleted from the company's files.`, status: 404 };
      // (its size first: no large file into memory)
      if (o.size > left) {
        await o.body.cancel().catch(() => {});
        return tooMuch;
      }
      data = new Uint8Array(await new Response(o.body).arrayBuffer());
    } else {
      const d = f?.data;
      data = d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : null;
    }
    if (!data) return { error: "sendMail(mail): a file is { name, data } (an ArrayBuffer) or { email, n }.", status: 400 };
    left -= data.byteLength;
    if (left < 0) return tooMuch;
    files.push({ name, data });
  }
  return files;
}
