// Plain text from an email's HTML (a received mail, an owner alert). No
// imports: what sends alerts can use it without the whole mail code.

/** Without these tags and what is in them, `put` in their place: the first
 *  one that opens, up to its own close. One without a close stays. One pass,
 *  also for a mail made to be slow: each tag is found to have no close once */
export function cutTags(html: string, tags: string[], put = ""): string {
  const open = new RegExp(`<(${tags.join("|")})\\b`, "gi");
  const unclosed = new Set<string>();
  let out = "";
  let at = 0;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    const tag = m[1].toLowerCase();
    if (unclosed.has(tag)) continue;
    const close = new RegExp(`</${tag}\\s*>`, "gi");
    close.lastIndex = open.lastIndex;
    if (!close.exec(html)) {
      unclosed.add(tag);
      continue;
    }
    out += html.slice(at, m.index) + put;
    at = open.lastIndex = close.lastIndex;
  }
  return out + html.slice(at);
}

/** Plain text from an email's HTML: lines kept at block ends and <br>,
 *  quoted parts (<blockquote>) left out, the usual entities decoded (a
 *  received mail: all of them, ideas/mime.ts textOfHtml). What
 *  is left of a quote with a quote in it, or one that never closes, gets a
 *  ">" line, so it still reads as one (quoted-mail.ts). */
export function htmlToText(html: string, decoded: (text: string) => string = usual): string {
  const s = cutTags(cutTags(String(html || "").slice(0, 400_000).replace(/[\u0001\u0002]/g, ""), ["script", "style", "head"]), ["blockquote"], "\n")
    .replace(/<\/?blockquote\b(?:[^<>]*>)?/gi, "\u0002$&\u0002")
    // (a block starts on a line of its own, also right after text: below)
    .replace(/<(?=(?:div|p|table|hr|h[1-6])\b)/gi, "\u0001<")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])\s*>/gi, "\n");
  // (after the last ">" there is no tag to look for: each "<" there would search to the end)
  const tagged = s.lastIndexOf(">") + 1;
  const text = (s.slice(0, tagged).replace(/<[^>]+>/g, "") + s.slice(tagged))
    .replace(/([^\s\u0001][ \t]*)\u0001/g, "$1\n")
    .replace(/\u0001/g, "")
    .replace(/\u0002+/g, "\n>\n");
  return decoded(text).replace(/\n{3,}/g, "\n\n");
}
const usual = (text: string): string =>
  text
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
