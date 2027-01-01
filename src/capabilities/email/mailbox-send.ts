// The mail app's Send (env.COMPANY sendMail, app-company-run.ts, which
// decides who may: the signed-in owner, never an AI). The app's id of the
// email is the one it is stored under and, with what is in it, its key at
// Resend: pressing Send twice, or again after no clear answer, sends it once.
import { MAIL_OUT, postCompanyEmail } from "./company-send";
import { docFileBytes } from "../files/doc-files";
import { keepSent, mailFile, type FilesAt } from "./mail-files";
import { shortHash, type MailSender } from "./mail";

type Out = { ok: true; data: { sent: true; id: string; note?: string; already?: true } } | { error: string; status: number; unsure?: true };
const no = (error: string, status = 400): Out => ({ error, status });
const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.length <= max ? v : null);
const ID = /^[\w-]{1,64}$/;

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
  const given = m.files === undefined || m.files === null ? [] : m.files;
  if (!id || !ID.test(id)) return no("sendMail(mail): id is the app's own id of this email (letters, digits, - and _).");
  if (!to || !cc || !bcc) return no(`sendMail(mail): to, cc and bcc are lists of addresses, at most ${MAIL_OUT.people} together.`);
  if (!subject || !body?.trim()) return no("sendMail(mail): a subject (at most 500 characters) and a text are needed.");
  if (!Array.isArray(given) || given.length > MAIL_OUT.files) return no(`sendMail(mail): files is a list of at most ${MAIL_OUT.files}.`);
  const answers = m.answers === undefined || m.answers === null ? undefined : text(m.answers, 64) ?? "";
  const known = (x: string) => [...at.sql.exec("SELECT origin FROM email WHERE id = ? AND copy_of IS NULL", x)][0] as { origin: string } | undefined;
  if (answers !== undefined && !known(answers)) return no("The email this answers isn't here any more.", 404);
  const key = `${at.companyId}/${id}`;
  if (sending.has(key)) return no("This email is being sent.", 409);
  sending.add(key);
  try {
    const before = known(id);
    if (before) return before.origin === "sent" ? { ok: true, data: { sent: true, id, already: true } } : no("Another email has this id.", 409);
    const files: { name: string; data: Uint8Array }[] = [];
    let left: number = MAIL_OUT.bytes;
    const tooMuch = no(`The files of one email can be at most ${MAIL_OUT.bytes / 1024 / 1024} MB together.`, 413);
    for (const f of given as Record<string, unknown>[]) {
      if (typeof f?.email === "string") {
        const kept = await mailFile(at, f.email, Number(f.n));
        if ("error" in kept) return kept;
        // (its size first: no large file into memory)
        if (kept.size > left) return tooMuch;
        const data = await docFileBytes(at.env, at.sql, at.companyId, kept.path);
        if (!data) return no(`${kept.name} was deleted from the company's files.`, 404);
        files.push({ name: kept.name, data });
      } else {
        const d = f?.data;
        const data = d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : null;
        if (!data) return no("sendMail(mail): a file is { name, data } (an ArrayBuffer) or { email, n }.");
        files.push({ name: String(f.name ?? ""), data });
      }
      left -= files[files.length - 1].data.byteLength;
      if (left < 0) return tooMuch;
    }
    // (as a reply card's, cards.ts: changed after a clear no, it is another email to Resend)
    const made = await shortHash(JSON.stringify([to, cc, bcc, subject, body, m.from ?? "", answers ?? "", files.map((f) => [f.name, f.data.byteLength])]));
    const out = await postCompanyEmail(
      sender,
      { to, cc, bcc, subject, body, ...(typeof m.from === "string" && m.from ? { from: m.from.slice(0, 254) } : {}), files },
      { idempotencyKey: `mail-${id}-${made}`, emailId: id, ...(answers ? { inReplyToEmailId: answers } : {}) }
    );
    if ("error" in out) return { error: out.details ? `${out.error}: ${out.details}` : out.error, status: out.unsure ? 502 : 422, ...(out.unsure ? { unsure: true as const } : {}) };
    if (answers) at.sql.exec("UPDATE email SET needs_reply = 0 WHERE id = ?", answers);
    await keepSent(at, out.email_id, files);
    return { ok: true, data: { sent: true, id: out.email_id, ...(out.note ? { note: out.note } : {}) } };
  } finally {
    sending.delete(key);
  }
}
