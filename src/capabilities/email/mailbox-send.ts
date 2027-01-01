// The mail app's Send (env.COMPANY sendMail, app-company-run.ts, which
// decides who may: the signed-in owner, never an AI). The app's id of the
// email is the one it is stored under and, with what is in it, its key at
// Resend: pressing Send twice sends it once.
//
// A try is written down before it goes out, and forgotten once we know. While
// we don't (no answer, a restart), every answer says `unsure`, and the id only
// takes the same email again, as long as Resend keeps the key.
//
// A planned email stays here (email_plan, its files in the company's files)
// until its time; then the object's alarm sends it the same way, with the
// limits and refusals of that day. Until then it is no email of the company's:
// nothing counts it, and taking it back is deleting a row.
import { MAIL_OUT, postCompanyEmail } from "./company-send";
import { filesPrefix } from "../files/doc-files";
import { dropSent, filesOf, keepSent, mailFile, type FilesAt } from "./mail-files";
import { answerHeaders, readyThreads } from "./mailbox";
import { markdownText, markdownToHtml } from "./newsletter";
import { CARD_TABLE_SQL } from "../../platform/cards";
import { sha256Hex } from "../../platform/encode";
import { shortHash, type MailSender } from "./mail";

type Out = { ok: true; data: { sent: true; id: string; note?: string; already?: true } | { sent: false; planned: string; id: string } } | { error: string; status: number; unsure?: true };
const no = (error: string, status = 400): Out => ({ error, status });
const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.length <= max ? v : null);
const ID = /^[\w-]{1,64}$/;

/** How far ahead an email can be planned, how many wait at most, and when one
 *  is tried again that maybe went out (Resend sends the same key once) */
const PLAN = { toMs: 365 * 86_400_000, max: 100, againMs: 5 * 60_000 } as const;

const PLAN_SQL = `CREATE TABLE IF NOT EXISTS email_plan (
  id TEXT PRIMARY KEY, -- the email's
  due INTEGER NOT NULL, -- when the owner wants it out
  at INTEGER, -- when the alarm takes it; NULL: it didn't go out, see error (cards.ts nextMailAt)
  made TEXT NOT NULL, -- a hash of what is in it
  mail TEXT NOT NULL, -- JSON: as sendFromMailApp takes it
  error TEXT -- why it didn't go out, or isn't known to have
)`;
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
 *  new one, or a file of an email we have), formatted? (body is Markdown: it
 *  goes out formatted, and as plain text), sendAt? (ISO: later, until then
 *  cancelMail takes it back) }. due: a planned one, from the alarm. */
export async function sendFromMailApp(sender: MailSender & { companyId: string }, at: FilesAt, input: unknown, due = false): Promise<Out> {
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
  const sendAt = m.sendAt === undefined || m.sendAt === null ? undefined : new Date(text(m.sendAt, 40) ?? "");
  if (sendAt && Number.isNaN(sendAt.getTime())) return no("sendMail(mail): sendAt is an ISO time.");
  if (sendAt && body.length > PLAN_CHARS) return no(`An email to send later can be at most ${PLAN_CHARS} characters.`);
  const answers = m.answers === undefined || m.answers === null ? undefined : text(m.answers, 64) ?? "";
  const known = (x: string) => [...at.sql.exec("SELECT origin FROM email WHERE id = ? AND copy_of IS NULL", x)][0] as { origin: string } | undefined;
  if (answers !== undefined && !known(answers)) return no("The email this answers isn't here any more.", 404);
  const key = `${at.companyId}/${id}`;
  if (sending.has(key)) return { error: "This email is being sent.", status: 409, unsure: true };
  sending.add(key);
  const { sql } = at;
  sql.exec(TRY_SQL);
  sql.exec(PLAN_SQL);
  sql.exec(CARD_TABLE_SQL);
  sql.exec("DELETE FROM email_try WHERE at < ?", Date.now() - TRY_DAYS * 86_400_000);
  const tried = () => [...sql.exec("SELECT made, headers, at FROM email_try WHERE id = ?", id)][0] as { made: string; headers: string; at: number } | undefined;
  /** It is out: the answered email waits for nothing any more, also not for a drafted reply */
  const finish = async (files: NewFile[]) => {
    if (answers) {
      sql.exec("UPDATE email SET needs_reply = 0 WHERE id = ?", answers);
      sql.exec(`UPDATE card SET status = 'rejected', decided_at = ?, result = 'Answered in the mail app' WHERE status = 'pending' AND ${REPLY_TO}`, new Date().toISOString(), answers);
    }
    // (a planned one's are there already)
    if (!due) await keepSent(at, id, files);
    sql.exec("DELETE FROM email_try WHERE id = ?", id);
    sql.exec("DELETE FROM email_plan WHERE id = ?", id);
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
    const made = await shortHash(JSON.stringify([to, cc, bcc, subject, body, from, answers ?? "", m.formatted === true, sendAt?.getTime() ?? 0, await Promise.all(files.map(async (f) => [f.name, await sha256Hex(f.data as Uint8Array<ArrayBuffer>)]))]));
    const plan = due ? undefined : planOf(sql, id);
    if (plan) {
      if (sendAt && plan.made === made && plan.at !== null) return { ok: true, data: { sent: false, planned: sendAt.toISOString(), id } };
      return no("This email is planned already. Take it back first.", 409);
    }
    const earlier = tried();
    if (earlier && earlier.made !== made) return no("It isn't clear whether this email went out, so it can't change now. Send it again as it was, or check with the person first.", 409);
    if (earlier && Date.now() - earlier.at > AGAIN_MS) return no("This was tried too long ago to try again safely. Check with the person whether it arrived.", 409);
    const mail = { to, cc, bcc, subject, body: m.formatted === true ? markdownText(body) : body, ...(m.formatted === true ? { html: formatted(body) } : {}), ...(from ? { from } : {}), files };
    const opts = { emailId: id, ...(answers ? { inReplyToEmailId: answers } : {}) };
    if (sendAt) {
      if (!(sendAt.getTime() > Date.now() && sendAt.getTime() < Date.now() + PLAN.toMs)) return no("An email can be planned from now to a year ahead.");
      if (Number(([...sql.exec("SELECT COUNT(*) AS n FROM email_plan")][0] as { n: number }).n) >= PLAN.max) return no(`At most ${PLAN.max} emails can wait for their time.`, 409);
      // (a no that is known now is said now, with the owner there)
      const may = await postCompanyEmail(sender, mail, { ...opts, check: true });
      if ("error" in may) return no(may.error, 422);
      await dropSent(at, id);
      await keepSent(at, id, files);
      if ((filesOf(sql, [id]).get(id)?.length ?? 0) !== files.length) {
        await dropSent(at, id);
        return no("Its files couldn't be kept until then. Try again.", 503);
      }
      const kept = { id, to, cc, bcc, subject, body, from, ...(answers ? { answers } : {}), formatted: m.formatted === true, files: files.map((_, i) => ({ email: id, n: i + 1 })) };
      sql.exec("INSERT INTO email_plan (id, due, at, made, mail) VALUES (?, ?, ?, ?, ?)", id, sendAt.getTime(), sendAt.getTime(), made, JSON.stringify(kept));
      return { ok: true, data: { sent: false, planned: sendAt.toISOString(), id } };
    }
    const headers = earlier ? earlier.headers : JSON.stringify(answers ? answerHeaders(sql, answers) : {});
    if (!earlier) sql.exec("INSERT INTO email_try (id, made, headers, at) VALUES (?, ?, ?, ?)", id, made, headers, Date.now());
    const out = await postCompanyEmail(sender, mail, { ...opts, idempotencyKey: `mail-${id}-${made}`, headers: JSON.parse(headers) });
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

/** An email's Markdown as a plain page: no look of ours, it is a person's letter */
const formatted = (md: string): string => `<!doctype html><html><body style="font:15px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif">${markdownToHtml(md)}</body></html>`;

/** (a row holds 2 MB, counted in bytes) */
const PLAN_CHARS = 100_000;
type Plan = { id: string; due: number; at: number | null; made: string; mail: string; error: string | null };
const planOf = (sql: any, id: string) => [...sql.exec("SELECT * FROM email_plan WHERE id = ?", id)][0] as Plan | undefined;

/** The planned emails whose time has come (the object's alarm, when cards.ts
 *  nextMailAt says so). One that maybe went out is tried again with the same
 *  key until that is known; one that didn't stays, and says why. */
export async function sendPlanned(sender: MailSender & { companyId: string }, at: FilesAt): Promise<void> {
  const { sql } = at;
  sql.exec(PLAN_SQL);
  for (const p of [...sql.exec("SELECT * FROM email_plan WHERE at <= ? ORDER BY at LIMIT 10", Date.now())] as Plan[]) {
    // (taken back, or taken by an alarm beside this one)
    if (planOf(sql, p.id)?.at !== p.at) continue;
    // First the time of the next try: a restart half way comes back then
    sql.exec("UPDATE email_plan SET at = ? WHERE id = ?", Date.now() + PLAN.againMs, p.id);
    const out = await sendFromMailApp(sender, at, JSON.parse(p.mail), true).catch((e): Out => (console.error("a planned email failed:", String(e).slice(0, 200)), { error: "Something went wrong.", status: 503, unsure: true }));
    if ("ok" in out) continue;
    const again = out.unsure && tryAt(sql, p.id) > Date.now() - AGAIN_MS + PLAN.againMs;
    sql.exec("UPDATE email_plan SET error = ?, at = CASE WHEN ? THEN at END WHERE id = ?", out.error, again ? 1 : 0, p.id);
  }
}
const tryAt = (sql: any, id: string) => Number(([...sql.exec("SELECT at FROM email_try WHERE id = ?", id)][0] as { at: number } | undefined)?.at) || 0;

/** The emails that wait for their time, and those that didn't go out then
 *  (failed: why; unsure: it isn't known) */
export function plannedMail(sql: any): Record<string, unknown>[] {
  sql.exec(PLAN_SQL);
  sql.exec(TRY_SQL);
  const plans = [...sql.exec("SELECT * FROM email_plan ORDER BY due, id")] as Plan[];
  const files = filesOf(sql, plans.map((p) => p.id));
  return plans.map((p) => {
    const m = JSON.parse(p.mail) as Record<string, unknown>;
    return { id: p.id, to: m.to, cc: m.cc, bcc: m.bcc, from: m.from, subject: m.subject, body: m.body, formatted: m.formatted, answers: m.answers ?? null, files: files.get(p.id) ?? [], sendAt: new Date(p.due).toISOString(), failed: p.error, unsure: !!tryAt(sql, p.id) };
  });
}

/** Take back a planned email, also one that didn't go out. The app keeps its
 *  draft, and can send it again. */
export async function cancelMail(at: FilesAt, id: string): Promise<{ ok: true; data: { cancelled: true } } | { error: string; status: number }> {
  const { sql } = at;
  sql.exec(PLAN_SQL);
  sql.exec(TRY_SQL);
  const plan = planOf(sql, id);
  if (!plan) return [...sql.exec("SELECT 1 FROM email WHERE id = ? AND origin = 'sent'", id)].length ? { error: "This email went out already.", status: 409 } : { error: "This email isn't planned.", status: 404 };
  if (sending.has(`${at.companyId}/${id}`) || (plan.at !== null && tryAt(sql, id))) return { error: "This email is going out, or maybe did: it can't be taken back.", status: 409 };
  sql.exec("DELETE FROM email_plan WHERE id = ?", id);
  await dropSent(at, id);
  return { ok: true, data: { cancelled: true } };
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
