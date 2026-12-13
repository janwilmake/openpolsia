// What never goes to a search service (exa.ts): text shaped like an email
// address, whoever's it is, and a page's address with a password or a
// sign-in code in it. Used on the founder's own details
// (founder-lookup.ts) and on what their AI asks for (mcp-web.ts).
// Strict on purpose: a refused search costs a rewrite, a sent address can't
// be taken back.

const utf8 = new TextDecoder();
const char = (code: number): string => (code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : "");
const NAMED: Record<string, string> = { commat: "@", period: ".", amp: "&", lt: "<", gt: ">", lpar: "(", rpar: ")", lsqb: "[", rsqb: "]", nbsp: " ", shy: "", equals: "=", quest: "?", num: "#", percnt: "%", sol: "/", semi: ";", lowbar: "_", quot: '"' };

/** One step: wide and look-alike forms as plain ones, invisible characters
 *  out, and one layer of %-codes, HTML entities and \u codes read */
const read = (t: string): string =>
  t
    .normalize("NFKC")
    .replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}�]/gu, "")
    .replace(/[。﹒]/g, ".")
    // %252540: every layer of the % itself at once
    .replace(/%(?:25)+(?=[0-9a-f]{2})/gi, "%")
    .replace(/(?:%[0-9a-f]{2})+/gi, (run) => utf8.decode(Uint8Array.from(run.slice(1).split("%"), (h) => parseInt(h, 16))))
    .replace(/&(?:amp;)*#x0{0,8}([0-9a-f]{1,6});?/gi, (_, h: string) => char(parseInt(h, 16)))
    .replace(/&(?:amp;)*#0{0,8}(\d{1,7});?/g, (_, d: string) => char(Number(d)))
    .replace(/&(?:amp;)*([a-z]{2,6});/gi, (all, n: string) => NAMED[n.toLowerCase()] ?? all)
    .replace(/\\(?:u([0-9a-f]{4})|u\{([0-9a-f]{1,6})\}|x([0-9a-f]{2}))/gi, (_, u?: string, b?: string, x?: string) => char(parseInt(u ?? b ?? x!, 16)));

/** The text as given, and as it reads after each step, until nothing changes */
export function decodings(text: string): string[] {
  const out = [text];
  for (let i = 0; i < 12; i++) {
    const next = read(out[out.length - 1]);
    if (next === out[out.length - 1]) break;
    out.push(next);
  }
  return out;
}

// (every repeat has an end: no text makes these slow)
const NAME = "[\\p{L}\\p{N}][\\p{L}\\p{N}._%+'-]{0,63}[\"']?";
const OPEN = "\\s{0,3}[([{<]\\s{0,3}";
const CLOSE = "\\s{0,3}[)\\]}>]\\s{0,3}";
const DOT = `(?:\\s?\\.|${OPEN}(?:dot|\\.)${CLOSE}|\\s{1,3}dot\\s{1,3})`;
const HOST = `(?:(?:[\\p{L}\\p{N}-]{1,63}${DOT}){1,9}(?:\\p{L}{2,63}|xn--[a-z0-9-]{1,59})|\\[[0-9a-f.:]{3,45}\\])`;
/** ada@example.com, "ada @example.com", "ada (at) example (dot) com", "ada at
 *  example.com"; not a profile (site.com/@ada.vale) or a version
 *  (react@18.2.0). "sales at example.com" is one too: nobody can tell it
 *  from an address written out. */
const EMAIL = new RegExp(`${NAME}(?:\\s{0,3}@\\s{0,3}|${OPEN}(?:at|@)${CLOSE}|\\s{1,3}at\\s{1,3})${HOST}`, "giu");

/** (a + in an address is a space) */
export const hasEmail = (text: string): boolean => decodings(text).some((t) => [t, t.replace(/\+/g, " ")].some((x) => x.search(EMAIL) >= 0));
/** The text without them; "" when one is only there in code */
export function withoutEmails(text: string): string {
  const out = text.normalize("NFKC").replace(EMAIL, " ");
  return hasEmail(out) ? "" : out;
}

/** Parts of an address that let someone in: ?token=, &api_key=,
 *  #access_token=, ;jsessionid=, X-Amz-Signature. A name counts as a whole,
 *  or by its last word (client_secret, resetToken); keyword, postcode and
 *  country_code don't. */
const SECRET_NAME = new RegExp(
  "^(?:code|key|pass|sid|auth|authorization|jwt|otp|ticket|(?:php|j|asp)?sess(?:ion)?_?id|x-(?:amz|goog)-.*)$" +
    "|(?:^|[-_.\\[])(?:(?:api|access|secret|private|share)[-_]?key|(?:oob|access|auth|authorization|verification|verify|confirmation|reset|login|signin|invite|security|otp)[-_]?code" +
    "|token|secret|sig|signature|password|passwd|pwd|session|session[-_]?id|ticket|credentials?)\\]?$",
  "i"
);
const camel = (name: string): string => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2");

/** A part of a path nobody can guess, so having it is being let in: a reset
 *  link's, a webhook's. Letters and digits mixed: 20 or more in a row, a
 *  UUID, or 24 in all with upper and lower case mixed in too. */
const randomPart = (part: string): boolean =>
  /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i.test(part) ||
  part.split(/[^A-Za-z0-9]+/).some((w) => /\d/.test(w) && /[a-z]/i.test(w) && (w.length >= 20 || (part.length >= 24 && w.length >= 8 && /[a-z]/.test(w) && /[A-Z]/.test(w))));

export function hasSecretInUrl(url: string): boolean {
  const named = decodings(url).some((t) => [...t.matchAll(/[?&#;]([^=&#?;/]{1,60})=[^&#;]/g)].some(([, name]) => SECRET_NAME.test(name) || SECRET_NAME.test(camel(name))));
  if (named) return true;
  const u = new URL(url);
  return `${u.pathname}/${u.hash}`.split(/[/#;]/).some((part) => decodings(part).some(randomPart));
}
