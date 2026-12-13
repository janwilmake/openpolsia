// What never goes to a search service (exa.ts): text shaped like an email
// address, whoever's it is. Used on the founder's own details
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

const NAME = "[\\p{L}\\p{N}][\\p{L}\\p{N}._%+'-]*";
const DOT = "(?:\\.|\\s*[([{]\\s*dot\\s*[)\\]}]\\s*)";
const HOST = `[\\p{L}\\p{N}-]+(?:${DOT}[\\p{L}\\p{N}-]+)*${DOT}(?:\\p{L}{2,}|xn--[a-z0-9-]+)`;
/** ada@example.com, "ada @ example.com", "ada (at) example (dot) com"; not a
 *  profile (site.com/@ada.vale) or a version (react@18.2.0) */
const EMAIL = new RegExp(`${NAME}(?:@|\\s+@\\s+|\\s*[([{]\\s*(?:at|@)\\s*[)\\]}]\\s*)${HOST}`, "giu");

export const hasEmail = (text: string): boolean => decodings(text).some((t) => t.search(EMAIL) >= 0);
/** The text without them; "" when one is only there %-coded */
export function withoutEmails(text: string): string {
  const out = text.normalize("NFKC").replace(EMAIL, " ");
  return hasEmail(out) ? "" : out;
}
