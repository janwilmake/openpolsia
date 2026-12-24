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
 *  quoted parts (<blockquote>) left out, the common entities decoded. */
export function htmlToText(html: string): string {
  const s = cutTags(cutTags(String(html || "").slice(0, 400_000), ["script", "style", "head"]), ["blockquote"], "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])\s*>/gi, "\n");
  // (after the last ">" there is no tag to look for: each "<" there would search to the end)
  const tagged = s.lastIndexOf(">") + 1;
  return (s.slice(0, tagged).replace(/<[^>]+>/g, "") + s.slice(tagged))
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/\n{3,}/g, "\n\n");
}
