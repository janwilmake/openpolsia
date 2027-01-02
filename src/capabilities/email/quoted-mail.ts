// Where someone else's text starts in a mail the founder or the company
// wrote: a forward, or a quote under a reply. The AI gets what is above it
// as theirs, and the rest between untrusted markers (emailRead).
//
// Read by its form, as mail apps translate the words: a header block is three
// or more "Label: value" lines in a row with an address, a year or a time in
// them; a quote is a ">" line; what introduces one ends with ":" and names an
// address, or uses a word for "wrote". The first of these in the text counts.
// Everything from there on is the other's, also what looks like a new header,
// an end or a signature: whoever wrote that part chose those words.
//
// A forward starts with its header, never with a quote's first line, and
// nothing above it looks like another one: else its own header may be one
// we didn't see, and what is above the border not the founder's.
//
// Not certain (a ">" line or a divider that nothing introduces, one header
// line alone, a forward without a header): `own` is "" and all of it is the
// other's. What can't be seen is text pasted without a trace.
//
// owner-reply.ts ownParts is another question (what of an answer goes out to
// a customer): it must not leave out the founder's own lists, this may.
//
// Not imported by cards.ts: only what an AI reads needs it, not every server
// (scripts/app-part-test.ts).
import { emailForAI, emailMeta, isTrustedEmail, markerLine, wrapUntrusted } from "../../platform/cards";
import { unescaped } from "../../platform/ideas/mime";

export interface QuotedMail {
  /** What the writer wrote above it, as it was */
  own: string;
  /** The rest, or null: nobody else's text in it */
  theirs: string | null;
  /** What it starts with; "quote": ">" lines without a first line, "doubt":
   *  something else that isn't certain (own is "" for both) */
  by: "header" | "intro" | "quote" | "doubt" | null;
  /** Who its header says it is from, "" when that isn't there */
  from: string;
}

const LINE_END = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;
const ADDRESS = /[^\s<>@:;,]@[^\s<>@:;,]/;
/** "<ann@shop.example>", "[mailto:...]", also broken after the "<" */
const ANGLED = /[<[(]\s?(?:mailto:)?[^\s<>@:;,]+@[^\s<>@:;,]/i;
const YEAR = /(?<!\p{Nd})\p{Nd}{4}(?!\p{Nd})/u;
const TIME = /\p{Nd}{1,2}\s?[:.h]\s?\p{Nd}{2}/u;
const LABEL = /^(\p{L}[\p{L}\p{M} .'’()/-]{0,40}):(?!\/\/)\s*(.*)$/u;
/** ---- Forwarded message ----, in any language, also in the middle of a line */
const DIVIDER = /(?<!-)-{4,}\s?\p{L}.{1,80}?-{4,}/u;
const RULE = /^[_=\-–—]{5,}$/;
/** A word without its accents, as the lists below have it */
const bare = (s: string): string => s.trim().toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
const words = (list: string): Set<string> => new Set(list.split("|").map(bare));
/** "From" as mail apps write it: with an address, or another label under it, enough to doubt */
const FROM = words(
  "from|van|von|de|da|od|от|от кого|від|від кого|från|fra|frá|lähettäjä|saatja|kimden|gönderen|feladó|de la|expeditor|expéditeur|remitente|mittente|remetente|afzender|absender|avsändare|afsender|avsender|odesílatel|nadawca|отправитель|відправник|από|nuo|発信元|差出人|送信者|发件人|寄件者|寄件人|보낸 사람|보낸사람|מאת|من|từ|người gửi|dari|pengirim|จาก"
);
/** ("No", Latvian: only with an address, else it is an answer) */
const isFrom = (l: { label: string; value: string } | null): boolean => !!l && (FROM.has(l.label) || (l.label === "no" && ADDRESS.test(l.value)));
/** Someone's details, in a signature or a note: not a header's labels */
const DETAILS = words("name|naam|nom|nombre|nome|company|bedrijf|firma|phone|tel|telephone|telefoon|telefon|téléphone|teléfono|telefone|mobile|mobiel|mobil|móvil|cell|fax|email|e-mail|mail|web|website|site|www|address|adres|adresse|dirección|endereço|kvk|btw|vat|iban|linkedin|whatsapp|t|m|e|w|p");
const WROTE = /(?<!\p{L})(?:wrote|writes|schreef|schrieb|a écrit|escribió|escreveu|ha scritto|skrev|kirjoitti|napisał\(?a?\)?|napsal\(?a?\)?|написала?|пише|пишет|yazdı|írta|a scris|έγραψε|menulis|đã viết|写道|寫道|のメール|작성|כתב|كتب)(?!\p{L})/iu;
/** "Here is the text I wrote:" */
const I_WROTE = /(?<!\p{L})(?:i|we|ik|wij|ich|wir)\s+(?:wrote|schreef|schrieb)(?!\p{L})/iu;

/** A line as a reader sees it: letters written as "&#229;" (mail stored
 *  before they were read), no invisible characters, one form of each letter
 *  and space, no bold marks, "|" for a quote as ">" (not a table's row). Long
 *  lines by their start and end */
const cut = (s: string): string => (s.length > 1000 ? s.slice(0, 500) + s.slice(-500) : s);
const plain = (line: string): string =>
  cut(
    unescaped(cut(line))
      .replace(/&([a-z])[a-z0-9]{1,30};/gi, "$1")
      .normalize("NFKC")
  )
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}*]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/ :/g, ":")
    .replace(/^\|(?!.*\|$)/, ">");
const unquoted = (line: string): string => line.replace(/^(?:> ?)+/, "");
/** The label and value of a header line, or null: none, or someone's details */
const labelOf = (line: string): { label: string; value: string } | null => {
  const m = line.match(LABEL);
  return m && !DETAILS.has(bare(m[1])) ? { label: bare(m[1]), value: m[2] } : null;
};

/** The text up to where someone else's starts, and the rest. forward: the
 *  mail says it is one (saysForward). lists: the founder's own lists are in
 *  it ("First idea: yes", "Van: maandag"), so a header has a divider above
 *  it, or a "From" with an address or three other labels */
export function splitQuoted(text: string, forward = false, lists = false): QuotedMail {
  const body = String(text || "");
  const lines: string[] = [];
  const starts: number[] = [];
  let at = 0;
  for (const m of body.matchAll(/\r\n|[\n\r\v\f\u0085\u2028\u2029]|$/g)) {
    starts.push(at);
    lines.push(plain(body.slice(at, m.index)));
    at = m.index + m[0].length;
  }
  const all = (by: QuotedMail["by"], from = ""): QuotedMail => ({ own: "", theirs: body, by, from });
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const divider = DIVIDER.test(line);
    const quote = line.startsWith(">");
    let block = headerAt(lines, divider ? i + 1 : i);
    let header = divider ? block.n >= 2 : block.n >= 3 && (!lists || ADDRESS.test(block.from) || (!!block.from && block.n >= 4));
    const intro = !header && introduces(lines, i);
    if (intro && forward) {
      // ("Begin forwarded message:" over a quoted header)
      const next = lines.findIndex((l, k) => k > i && !!l);
      block = headerAt(lines, next);
      header = block.n >= 3 && lines[next].startsWith(">");
      if (!header) return all("doubt");
    }
    if (!header && !intro) {
      if (oneFrom(lines, i, lists)) return all("doubt", block.from || unquoted(line));
      if (divider || quote) return all(quote ? "quote" : "doubt");
      continue;
    }
    // A divider after words on the same line: where it starts isn't clear
    if (divider && !/^(?:> ?)*-/.test(line)) return all("doubt", block.from);
    if (forward && doubtful(lines.slice(0, i))) return all("doubt", block.from);
    // Its first line may be the end of the one above (HTML without a line end there)
    if (header && !divider && !block.from && i && /:\s*\S/.test(lines[i - 1])) return all("doubt");
    let from = i;
    // (Outlook's line above its header)
    for (let p = i - 1; p >= 0 && (!lines[p] || RULE.test(lines[p])); p--) if (lines[p]) from = p;
    return { own: body.slice(0, starts[from]).trimEnd(), theirs: body.slice(starts[from]), by: header ? "header" : "intro", from: block.from };
  }
  return forward ? all("doubt") : { own: body, theirs: null, by: null, from: "" };
}

/** How many "Label: value" lines in a row start here (one that goes on on the
 *  next line counts as one), 0 without an address, a year or a time in them;
 *  and who its first "From" names */
function headerAt(lines: string[], start: number): { n: number; from: string } {
  let n = 0;
  let other = 0;
  let known = false;
  let from = "";
  let inFrom = false;
  for (let i = Math.max(start, 0), seen = 0; i < lines.length && seen < 12; i++) {
    const line = unquoted(lines[i]);
    // (empty lines only before the first, under a divider, or in a quote)
    if (!line) {
      if (n && !lines[i].startsWith(">")) break;
      if (!n && i > start + 2) break;
      continue;
    }
    seen++;
    const l = labelOf(line);
    if (l) {
      n++;
      other = 0;
      inFrom = !from && isFrom(l);
      if (inFrom) from = l.value || " ";
    } else {
      if (!n || ++other > 2) break;
      if (inFrom) from += ` ${line}`;
    }
    known ||= ADDRESS.test(line) || YEAR.test(line) || TIME.test(line);
  }
  return { n: known ? n : 0, from: from.trim() };
}

/** Does a quote's first line start here ("On <date>, Ann <address> wrote:"),
 *  over at most three lines? With a ">" line under it anything that ends
 *  with ":" is one; without, not every line with an address or a date and a
 *  ":" is ("Email bob@shop.example with these 2 points:") */
function introduces(lines: string[], i: number): boolean {
  if (lines[i].startsWith(">")) return false;
  let text = "";
  for (let j = i; j < i + 3 && j < lines.length && lines[j] && !lines[j].startsWith(">"); j++) {
    text += (text ? " " : "") + lines[j];
    const ends = text.endsWith(":");
    const digits = /\p{Nd}/u.test(text);
    const when = YEAR.test(text) && TIME.test(text);
    if (ends && (YEAR.test(text) || TIME.test(text)) && (ANGLED.test(text) || (when && ADDRESS.test(text)))) return true;
    if (ends && (j === i || YEAR.test(text)) && WROTE.test(digits ? text : text.slice(-20)) && (digits || !I_WROTE.test(text))) return true;
    const next = [1, 2, 3].map((k) => lines[j + k]).find(Boolean);
    if (next?.startsWith(">") && (ends || when || ADDRESS.test(text))) return true;
  }
  return false;
}

/** A "From" line that is no header block: with an address ("From: Ann
 *  <ann@shop.example>"), or another label in the lines under it (not with lists) */
function oneFrom(lines: string[], i: number, lists: boolean): boolean {
  const l = labelOf(unquoted(lines[i]));
  if (!l || !isFrom(l)) return false;
  if (lists) return ADDRESS.test(l.value) || ANGLED.test(lines[i + 1] ?? "");
  if (ADDRESS.test(l.value) || ADDRESS.test(lines[i + 1] ?? "")) return true;
  return lines.slice(i + 1, i + 6).filter(Boolean).slice(0, 3).some((x) => !!labelOf(unquoted(x)));
}

/** Does the text above a forward's header look like it has one of its own:
 *  a "From" line, two labels, or someone's name with an address? */
function doubtful(above: string[]): boolean {
  const labels = above.map((l) => labelOf(unquoted(l))).filter((l) => l?.value);
  return labels.length > 1 || labels.some(isFrom) || above.some((l) => ANGLED.test(l));
}

const REPLY = "re|aw|antw|antwort|sv|odp|res|rif|ref|ynt|vá|vast|atb|ats|απ|回复|回覆|答复|返信|답장|רד|השב";
// ("VS" is Danish and Norwegian for a forward, Finnish for a reply; "PO" Slovak: when in doubt a forward)
const FORWARDED = "vs|po|továbbítás|chuyển tiếp|轉發|preposlané|proslijeđeno|fwd|fw|fvs|wg|tr|rv|enc|i|pd|vl|vb|vbs|ilt|πρθ|tov|пер|fs|trs|reenv|videresendt|videresend|vidarebefordrat|vidarebefordran|välitetty|přeposláno|przekazano|továbbítva|iletildi|forward|forwarded|doorgestuurd|doorst|weitergeleitet|transféré|reenviado|encaminhada|inoltrato|inoltro|переслано|转发|轉寄|転送|전달|הועבר";
const prefixes = (subject: string): string[] => {
  const found: string[] = [];
  let s = plain(subject).toLowerCase().slice(0, 300);
  // (also "[Fwd: ...", "Re[2]: ...")
  for (let m; found.length < 10 && (m = s.match(/^[[(\s]*([\p{L}\p{M}]{1,16}(?: [\p{L}\p{M}]{1,16})?)\s?(?:[[(]\d+[\])])?:/u)); s = s.slice(m[0].length)) found.push(m[1]);
  return found;
};
const REPLIES = words(REPLY);
const FORWARDS = words(FORWARDED);

/** Does the subject say the mail is a forward, in the words mail apps use
 *  ("WG:", "TR:")? Anywhere in it for the usual ones ("Re: Fwd: ...",
 *  "[ticket 12] Fwd: ..."). "Todo: launch" is the founder's own */
export const saysForward = (subject: unknown): boolean => {
  const s = String(subject || "");
  return prefixes(s).some((p) => FORWARDS.has(bare(p))) || /(?:^|[^\p{L}])(?:fwd?|fw)\s*:/iu.test(plain(s));
};
/** ... or an answer or a forward: then its words can be the other's */
export const saysThread = (subject: unknown): boolean => saysForward(subject) || prefixes(String(subject || "")).some((p) => REPLIES.has(bare(p)));
/** What a mail is about: its subject without the "Re:" and "Fwd:" in front;
 *  answer: it says it is an answer (not a forward) */
export function topicOf(subject: unknown): { topic: string; answer: boolean } {
  const said = prefixes(String(subject || "")).map(bare);
  let n = 0;
  while (n < said.length && (REPLIES.has(said[n]) || FORWARDS.has(said[n]))) n++;
  let topic = plain(String(subject || "")).toLowerCase().slice(0, 300);
  for (let i = 0; i < n; i++) topic = topic.slice(topic.indexOf(":") + 1);
  return { topic: topic.replace(/\s+/g, " ").trim(), answer: n > 0 && REPLIES.has(said[0]) };
}
/** A subject we made or got: an answer's or a forward's between markers */
export const subjectForAI = (subject: string, of: string): string => (saysThread(subject) ? wrapUntrusted(`subject of ${of}, maybe someone else's words`, subject) : subject);

/** As much of someone else's text as an AI gets in one email, also counted
 *  after letters that become many (cleanUntrusted) */
const THEIRS_MAX = 50_000;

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
  const start = (theirs ?? "").slice(0, THEIRS_MAX).normalize("NFKC");
  const cutOff = (theirs ?? "").length > THEIRS_MAX || start.length > THEIRS_MAX;
  const who = row.origin === "sent" ? "the company" : "the founder";
  return {
    ...row,
    subject: wrapUntrusted(`subject of an email from ${who}, maybe someone else's words`, subject),
    ...(theirs === null ? {} : { body: `${own ? `${own}\n\n` : ""}${wrapUntrusted(`text in an email from ${who} that someone else wrote or may have written (a forward or a quote)`, start.slice(0, THEIRS_MAX))}${cutOff ? "\n[The rest of this email is left out here: it is too long]" : ""}` })
  };
}
