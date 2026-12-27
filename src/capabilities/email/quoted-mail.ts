// Where someone else's text starts in a mail the founder or the company
// wrote: a forward, or a quote under a reply. The AI gets what is above it
// as theirs, and the rest between untrusted markers (emailRead).
//
// Read by its form, not by its language: mail apps translate the words, so
// a header block is three or more "Label: value" lines in a row with an
// address, a year or a time in them; a quote is a ">" line; what introduces
// one ends with ":" and names an address, or a date with a time. The first of
// these in the text counts. Everything from there on is the other's, also
// what looks like a new header, an end or a signature: whoever wrote that
// part chose those words.
//
// Not certain (a ">" line or a divider that nothing introduces, one header
// line alone, a forward by its subject without any of these): `own` is ""
// and all of it is the other's. What can't be seen is text pasted without a
// trace.
//
// owner-reply.ts ownParts is another question (what of an answer goes out to
// a customer): it must not leave out the founder's own lists, this may.
//
// Not imported by cards.ts: only what an AI reads needs it, not every server
// (scripts/app-part-test.ts).
import { emailForAI, emailMeta, isTrustedEmail, markerLine, wrapUntrusted } from "../../platform/cards";

export interface QuotedMail {
  /** What the writer wrote above it, as it was */
  own: string;
  /** The rest, or null: nobody else's text in it */
  theirs: string | null;
  /** It starts with a forward's or reply's header block, not a quote */
  header: boolean;
}

const LINE_END = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;
const ADDRESS = /[^\s<>@:;,]@[^\s<>@:;,]/;
const YEAR = /(?<!\p{Nd})\p{Nd}{4}(?!\p{Nd})/u;
const TIME = /\p{Nd}{1,2}\s?[:.h]\s?\p{Nd}{2}/u;
const LABEL = /^(\p{L}[\p{L}\p{M} .'’()/-]{0,40}):(?!\/\/)\s*(.*)$/u;
/** ---- Forwarded message ----, in any language, also in the middle of a line */
const DIVIDER = /-{4,}\s?\p{L}[^-]{1,80}-{4,}/u;
const RULE = /^[_=\-–—]{5,}$/;
/** "From" as mail apps write it: one such line with an address is enough to doubt */
const FROM = new Set(
  "from|van|von|de|da|od|от|от кого|від|від кого|från|fra|frá|lähettäjä|saatja|kimden|gönderen|feladó|de la|expeditor|expéditeur|remitente|mittente|remetente|afzender|absender|avsändare|afsender|avsender|odesílatel|nadawca|отправитель|відправник|από|no|nuo|発信元|差出人|送信者|发件人|寄件者|寄件人|보낸 사람|보낸사람|מאת|من|từ|người gửi|dari|pengirim|จาก".split("|")
);

/** A line as a reader sees it: no invisible characters, one form of each
 *  letter and space, no bold marks. Long lines by their start and end */
const plain = (line: string): string =>
  (line.length > 1000 ? line.slice(0, 500) + line.slice(-500) : line)
    .normalize("NFKC")
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}*]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/ :/g, ":");
const unquoted = (line: string): string => line.replace(/^(?:> ?)+/, "");

/** The text up to where someone else's starts, and the rest. `forward`: the
 *  mail says it is one (saysForward), so without a header all is doubtful */
export function splitQuoted(text: string, forward = false): QuotedMail {
  const body = String(text || "");
  const lines: string[] = [];
  const starts: number[] = [];
  let at = 0;
  for (const m of body.matchAll(/\r\n|[\n\r\v\f\u0085\u2028\u2029]|$/g)) {
    starts.push(at);
    lines.push(plain(body.slice(at, m.index)));
    at = m.index + m[0].length;
  }
  const all: QuotedMail = { own: "", theirs: body, header: false };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const divider = DIVIDER.test(line);
    const quote = line.startsWith(">");
    const labels = labelsFrom(lines, divider ? i + 1 : i);
    const header = divider ? labels >= 2 : labels >= 3;
    if (!header && !introduces(lines, i)) {
      if (divider || quote || oneFrom(lines, i)) return all;
      continue;
    }
    // A divider after words on the same line: where it starts isn't clear
    if (divider && !/^(?:> ?)*-/.test(line)) return all;
    let from = i;
    // (Outlook's line above its header)
    for (let p = i - 1; p >= 0 && (!lines[p] || RULE.test(lines[p])); p--) if (lines[p]) from = p;
    return { own: body.slice(0, starts[from]).trimEnd(), theirs: body.slice(starts[from]), header };
  }
  return forward ? all : { own: body, theirs: null, header: false };
}

/** How many "Label: value" lines in a row start here (one that goes on on the
 *  next line counts as one); 0 without an address, a year or a time in them */
function labelsFrom(lines: string[], start: number): number {
  let n = 0;
  let other = 0;
  let known = false;
  for (let i = start, seen = 0; i < lines.length && seen < 12; i++) {
    const line = unquoted(lines[i]);
    // (empty lines only before the first, under a divider, or in a quote)
    if (!line) {
      if (n && !lines[i].startsWith(">")) break;
      if (!n && i > start + 2) break;
      continue;
    }
    seen++;
    if (LABEL.test(line)) {
      n++;
      other = 0;
    } else if (!n || ++other > 2) break;
    known ||= ADDRESS.test(line) || YEAR.test(line) || TIME.test(line);
  }
  return known ? n : 0;
}

/** Does a quote's first line start here ("On <date>, Ann <address> wrote:"),
 *  over at most three lines? With a ">" line under it anything that ends
 *  with ":" is one */
function introduces(lines: string[], i: number): boolean {
  if (lines[i].startsWith(">")) return false;
  let text = "";
  for (let j = i; j < i + 3 && j < lines.length && lines[j] && !lines[j].startsWith(">"); j++) {
    text += (text ? " " : "") + lines[j];
    const names = ADDRESS.test(text) || (YEAR.test(text) && TIME.test(text));
    const ends = text.endsWith(":");
    if (ends && names && /\p{Nd}/u.test(text)) return true;
    const next = [1, 2, 3].map((k) => lines[j + k]).find(Boolean);
    if (next?.startsWith(">") && (ends || names)) return true;
  }
  return false;
}

/** One header line alone: "From: Ann <ann@shop.example>" */
function oneFrom(lines: string[], i: number): boolean {
  const m = unquoted(lines[i]).match(LABEL);
  return !!m && FROM.has(m[1].trim().toLowerCase()) && (ADDRESS.test(m[2]) || ADDRESS.test(lines[i + 1] ?? ""));
}

const REPLY = "re|aw|antw|antwort|sv|vs|odp|res|rif|ref|ynt|vá|vast|atb|ats|απ|回复|回覆|答复|返信|답장|רד|השב";
const FORWARDED = "forward|forwarded|doorgestuurd|doorst|weitergeleitet|transféré|reenviado|encaminhada|inoltrato|inoltro|переслано|转发|轉寄|転送|전달|הועבר";
const prefixes = (subject: string): string[] => {
  const found: string[] = [];
  let s = plain(subject).toLowerCase().slice(0, 300);
  // (also "[Fwd: ...", "Re[2]: ...")
  for (let m; found.length < 10 && (m = s.match(/^[[(\s]*([\p{L}\p{M}]{1,16})\s?(?:[[(]\d+[\])])?:/u)); s = s.slice(m[0].length)) found.push(m[1]);
  return found;
};
const isReply = (p: string) => REPLY.split("|").includes(p);

/** Does the subject say the mail is a forward: a word for it, or a short
 *  prefix ("WG:", "TR:") that isn't one for a reply. Anywhere in it for the
 *  usual ones ("Re: Fwd: ...", "[ticket 12] Fwd: ...") */
export const saysForward = (subject: unknown): boolean => {
  const s = String(subject || "");
  return prefixes(s).some((p) => !isReply(p) && ([...p].length <= 4 || FORWARDED.split("|").includes(p))) || /(?:^|[^\p{L}])(?:fwd?|fw)\s*:/iu.test(plain(s));
};
/** ... or an answer or a forward: then its words can be the other's */
export const saysThread = (subject: unknown): boolean => saysForward(subject) || prefixes(String(subject || "")).some(isReply);

/** An email as listMail and readMail (`full`) return it. The company's own
 *  and the founder's as it is stored, but what they forwarded or quoted in it
 *  (splitQuoted), and a subject that comes with it, between untrusted
 *  markers; all other mail as emailMeta and emailForAI. */
export function emailRead(row: any, founderEmail: string | undefined, full: boolean) {
  if (!isTrustedEmail(row, founderEmail)) return full ? emailForAI(row) : emailMeta(row);
  const body = String(row.body || "");
  const subject = String(row.subject || "");
  // What the company sent under "Fwd:" was written here; the founder's forward came from a mail app
  const mail = splitQuoted(body, row.origin !== "sent" && saysForward(subject));
  // (theirs is cleaned as it is wrapped; a line like our markers in the rest: none of it is certain)
  const odd = [subject, ...mail.own.split(LINE_END)].some(markerLine);
  const { own, theirs } = odd ? { own: "", theirs: body } : mail;
  if (theirs === null && !saysThread(subject)) return row;
  const who = row.origin === "sent" ? "the company" : "the founder";
  return {
    ...row,
    subject: wrapUntrusted(`subject of an email from ${who}, maybe someone else's words`, subject),
    ...(theirs === null ? {} : { body: `${own ? `${own}\n\n` : ""}${wrapUntrusted(`text in an email from ${who} that someone else wrote or may have written (a forward or a quote)`, theirs)}` })
  };
}
