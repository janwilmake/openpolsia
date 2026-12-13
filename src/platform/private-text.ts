// What never goes to a search service (exa.ts): text shaped like an email
// address, whoever's it is, and a page's address with a password or a
// sign-in code in it. Used on the founder's own details
// (founder-lookup.ts) and on what their AI asks for (mcp-web.ts).

/** The text as given, and with its %-codes read once, twice, three times.
 *  Only the ASCII ones: an address and its signs need no others. */
export function decodings(text: string): string[] {
  const out = [text.normalize("NFKC")];
  for (let i = 0; i < 3; i++) {
    const next = out[out.length - 1].replace(/%([0-7][0-9a-f])/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
    if (next === out[out.length - 1]) break;
    out.push(next);
  }
  return out;
}

// (every repeat has an end: no text makes these slow)
const NAME = "[\\p{L}\\p{N}][\\p{L}\\p{N}._%+'-]{0,63}";
const DOT = "(?:\\.|\\s{0,3}[([{]\\s{0,3}dot\\s{0,3}[)\\]}]\\s{0,3})";
const HOST = `(?:[\\p{L}\\p{N}-]{1,63}${DOT}){1,9}(?:\\p{L}{2,63}|xn--[a-z0-9-]{1,59})`;
/** ada@example.com, "ada @ example.com", "ada (at) example (dot) com"; not a
 *  profile (site.com/@ada.vale) or a version (react@18.2.0) */
const EMAIL = new RegExp(`${NAME}(?:@|\\s{1,3}@\\s{1,3}|\\s{0,3}[([{]\\s{0,3}(?:at|@)\\s{0,3}[)\\]}]\\s{0,3})${HOST}`, "giu");

export const hasEmail = (text: string): boolean => decodings(text).some((t) => t.search(EMAIL) >= 0);
/** The text without them; "" when one is only there %-coded */
export function withoutEmails(text: string): string {
  const out = text.normalize("NFKC").replace(EMAIL, " ");
  return hasEmail(out) ? "" : out;
}

/** Parts of an address that let someone in: ?token=, &api_key=,
 *  #access_token=, X-Amz-Signature. A name counts as a whole, or by its last
 *  word (client_secret, resetToken); keyword, postcode and design don't. */
const SECRET_NAME = /^(?:code|key|pass|sid|auth|authorization|jwt|otp|x-(?:amz|goog)-.*)$|(?:^|[-_.\[])(?:(?:api|access|secret|private)[-_]?key|token|secret|sig|signature|password|passwd|pwd|session|session[-_]?id|credentials?)\]?$/i;
const camel = (name: string): string => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2");

export const hasSecretInUrl = (url: string): boolean =>
  decodings(url).some((t) => [...t.matchAll(/[?&#;]([^=&#?;/]{1,60})=[^&#;]/g)].some(([, name]) => SECRET_NAME.test(name) || SECRET_NAME.test(camel(name))));
