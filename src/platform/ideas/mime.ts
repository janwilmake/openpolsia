// The text of an email as it was sent: nested parts (an attachment, a logo
// in the signature), the part's own encoding and character set. Attached
// files and attached emails are never read, only their names. For the
// answers to ideas@ (replies.ts, mailText: short) and for mail to a company
// (inbound-mail.ts fromCloudflare, mailBody: all of it). Anyone can write,
// so each step is one pass over the text.
import { cutTags, htmlToText } from "../../capabilities/email/html-text";
import { decodeMimeWords } from "../../capabilities/email/mail";

/** The text is in front, attachments behind it */
const READ_MAX = 1_000_000;
const PART_MAX = 300_000;
/** What the patterns that look for an answer get to see (replies.ts) */
const TEXT_MAX = 20_000;
const LINE_MAX = 600;
export const short = (text: string): string =>
  text
    .slice(0, TEXT_MAX)
    .split("\n")
    .map((l) => l.slice(0, LINE_MAX))
    .join("\n");

// Windows-1252's 0x80 to 0x9F; the rest is Latin-1, which is sent by the
// same names
const CP1252 = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";
const western = (bytes: string): string => bytes.replace(/[\x80-\x9f]/g, (c) => CP1252[c.charCodeAt(0) - 0x80]);

function inCharset(bytes: string, charset: string): string {
  const name = charset.trim().toLowerCase();
  if (/^(iso-?8859-1|latin-?1|windows-1252|cp-?1252)$/.test(name)) return western(bytes);
  try {
    return new TextDecoder(name && name !== "us-ascii" ? name : "utf-8", { fatal: true }).decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0)), { stream: true }); // (stream: cut in the middle of a letter is fine)
  } catch {
    // Another name than it says, or one we don't know
    return western(bytes);
  }
}

function decoded(body: string, encoding: string, charset: string): string {
  const how = encoding.trim().toLowerCase();
  let bytes = body;
  if (how === "quoted-printable") bytes = body.replace(/=[ \t]*\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  else if (how === "base64") {
    try {
      const b = body.replace(/[^A-Za-z0-9+/]/g, "");
      bytes = atob(b.length % 4 === 1 ? b.slice(0, -1) : b);
    } catch {
      return "";
    }
  }
  return inCharset(bytes, charset);
}

const param = (header: string, name: string): string => {
  const m = header.match(new RegExp(`;\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i"));
  return m ? (m[1] ?? m[2]) : "";
};

/** The name a part gives its file, or "" (name*=UTF-8''..., or encoded words) */
function fileName(disposition: string, type: string): string {
  const star = param(disposition, "filename\\*") || param(type, "name\\*");
  const coded = star.match(/^[^']*'[^']*'(.*)$/)?.[1];
  if (coded) {
    try {
      return decodeURIComponent(coded);
    } catch {}
  }
  return decodeMimeWords(param(disposition, "filename") || param(type, "name"));
}

type Text = { html: boolean; text: string };
/** Every text part of a mail that isn't an attachment, in order; files: the
 *  names of the attachments (not the pictures inside the text). A text part
 *  with a file's name is an attachment, however it is shown; but in a mail
 *  without any other text, the first one is what the sender wrote */
function texts(mail: string, out: Text[], files: string[] = []): void {
  const named: { at: number; text: Text }[] = [];
  walk(mail, 0, true, out, files, named);
  if (out.length || !named.length) return;
  out.push(named[0].text);
  files.splice(named[0].at, 1);
}
/** own: the mail itself, one version of its text (multipart/alternative), or
 *  the start of one that comes with its pictures: a name there says nothing */
function walk(part: string, depth: number, own: boolean, out: Text[], files: string[], named: { at: number; text: Text }[]): void {
  const end = part.match(/\r?\n\r?\n/);
  // (a part without headers starts with the empty line)
  const bare = /^\r?\n/.test(part);
  const head = bare || !end ? "" : part.slice(0, Math.min(end.index!, TEXT_MAX));
  const body = bare ? part.replace(/^\r?\n/, "") : end ? part.slice(end.index! + end[0].length) : "";
  const header = (name: string) => head.replace(/\r?\n[ \t]+/g, " ").match(new RegExp(`^${name}:[ \\t]*(.*)$`, "im"))?.[1].trim() ?? "";
  const type = header("content-type") || "text/plain";
  const disposition = header("content-disposition");
  if (/^attachment\b/i.test(disposition) || (!/^(text|multipart)\//i.test(type) && !header("content-id"))) {
    files.push(fileName(disposition, type) || "a file");
    return;
  }
  if (/^multipart\//i.test(type)) {
    const boundary = param(type, "boundary");
    if (!boundary || depth > 8) return;
    // (at most 70 by its standard)
    if (boundary.length > 200) throw new Error("boundary too long");
    const parts = ("\n" + body).split(new RegExp(`\\r?\\n--${boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=--|[ \\t]*\\r?\\n)`));
    const versions = /^multipart\/alternative\b/i.test(type);
    const withPictures = own && /^multipart\/related\b/i.test(type);
    for (const [i, p] of parts.slice(1, 50).entries()) {
      if (p.startsWith("--")) break;
      walk(p.replace(/^[ \t]*\r?\n/, ""), depth + 1, versions || (withPictures && !i), out, files, named);
    }
    return;
  }
  const html = /^text\/html\b/i.test(type);
  const name = own ? "" : fileName(disposition, type);
  const text = html || /^text\/plain\b/i.test(type) ? { html, text: decoded(body.slice(0, PART_MAX), header("content-transfer-encoding"), param(type, "charset")) } : null;
  if (text && !name) out.push(text);
  if (text && name) named.push({ at: files.length, text });
  if (name) files.push(name);
}

// &nbsp; is 160 and so on, then the ones with a place of their own
const LATIN =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml".split(" ");
const ENTITIES: Record<string, string> = {
  ...Object.fromEntries(LATIN.map((name, i) => [name, String.fromCharCode(160 + i)])),
  ...{ nbsp: " ", shy: "", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", ndash: "–", mdash: "—", hellip: "…", bull: "•", euro: "€", oelig: "œ", OElig: "Œ", Scaron: "Š", scaron: "š", Zcaron: "Ž", zcaron: "ž", Ccaron: "Č", ccaron: "č", Yuml: "Ÿ", colon: ":", commat: "@", zwnj: "", zwj: "" }
};
/** Letters by name or number; a name we don't know stays as it is */
export const unescaped = (s: string): string =>
  s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,7}));/gi, (m, dec, hex, name) => {
    // (the usual ones also in capitals: "&LT;")
    if (/^(nbsp|amp|lt|gt|quot|apos)$/i.test(name ?? "")) name = name.toLowerCase();
    if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : m;
    const n = dec ? Number(dec) : parseInt(hex, 16);
    if (!n || (n >= 0xd800 && n < 0xe000)) return "";
    return n < 0x110000 ? String.fromCodePoint(n) : m;
  });

/** Lines of text from HTML. A quoted email becomes one ">" line: a
 *  <blockquote>, or what Gmail and Yahoo put their quote in, up to the end of
 *  the <blockquote> in it. Outlook only marks the lines above its quote */
function fromHtml(html: string): string {
  // (after the last "-->" there is no comment to look for)
  const commented = html.lastIndexOf("-->") + 3;
  const s = cutTags(html.slice(0, commented).replace(/<!--[\s\S]*?-->/g, "") + html.slice(commented), ["script", "style", "head", "title"]);
  let out = "";
  let quote = 0; // <blockquote>s we are in
  let divs = 0; // <div>s since the one of a quote, 0: not in one
  for (const [t] of s.matchAll(/<[^<>]*>|[^<]+|</g)) {
    const quoted = quote > 0 || divs > 0;
    if (t.length < 2 || t[0] !== "<") {
      if (!quoted) out += unescaped(t.replace(/\s+/g, " "));
      continue;
    }
    const [, end, name] = t.match(/^<(\/?)([a-z][a-z0-9]*)/i) ?? [];
    const tag = name?.toLowerCase();
    if (tag === "blockquote") {
      if (!end) quote++;
      else if (quote && !--quote) divs = 0;
    } else if (tag === "div" && divs) divs += end ? -1 : 1;
    else if (tag === "div" && !end && !quote && /gmail_quote|yahoo_quoted/.test(t)) divs = 1;
    else if (tag === "div" && !end && /divRplyFwdMsg/.test(t)) out += "\n-----\n";
    if (!quoted && (quote || divs)) out += "\n>\n";
    else if (!quoted && (tag === "br" || (end && /^(p|div|li|tr|h[1-6])$/.test(tag ?? "")))) out += "\n";
    if (out.length > TEXT_MAX) break;
  }
  return out;
}

const asBytes = (raw: Uint8Array): string => {
  let bytes = "";
  for (let i = 0; i < raw.length && i < READ_MAX; i += 8192) bytes += String.fromCharCode(...raw.subarray(i, i + 8192));
  return bytes;
};

/** The text of a received email that only has HTML */
export const textOfHtml = (html: string): string => htmlToText(html, unescaped);

/** All the text of an email to a company (its HTML part as text when there
 *  is no other) and the names of its attachments; null: not to be read */
export function mailBody(raw: Uint8Array): { text: string; attachments: string[] } | null {
  try {
    const out: { html: boolean; text: string }[] = [];
    const attachments: string[] = [];
    texts(asBytes(raw), out, attachments);
    const written = (html: boolean) => out.find((t) => t.html === html && t.text.trim())?.text;
    return { text: (written(false) ?? textOfHtml(written(true) ?? "")).replace(/\r\n/g, "\n").trim(), attachments };
  } catch (e) {
    console.error("inbound mail not read", String(e).slice(0, 120));
    return null;
  }
}

/** The text someone wrote, or null: not to be read */
export function mailText(raw: Uint8Array): string | null {
  try {
    const out: { html: boolean; text: string }[] = [];
    texts(asBytes(raw), out);
    const plain = out.find((t) => !t.html && t.text.trim());
    const html = out.find((t) => t.html && t.text.trim());
    return short(plain ? plain.text : html ? fromHtml(html.text) : "");
  } catch (e) {
    console.error("ideas mail not read", String(e).slice(0, 120));
    return null;
  }
}
