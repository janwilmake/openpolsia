// Text from outside as it is stored, between wrapUntrusted's markers: an
// agent writes back what it read, and cleanUntrusted's changes (">>>", "™",
// "…", joined emoji) would end up in the file. Left out are only lines that
// read as a marker, and characters that hide text. The same rules, name and
// answer as wrapDocument in platform/cards.ts (the editFile change): once
// both are in, that one stays and this file goes.
import { cleanUntrusted, wrapUntrusted } from "../../platform/cards";

/** Does it (on one line) read as one of our markers, in any spelling? */
const isMarker = (text: string) => cleanUntrusted(text.replace(/\n/g, " ")) === "[line removed]";

// Unicode's tag characters (but in the flags of England, Scotland and
// Wales), bidi controls, and variation selectors in a row
const HIDES_TEXT = /\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}|[\u{E0000}-\u{E007F}]+|\p{Bidi_Control}+|[︀-️\u{E0100}-\u{E01EF}]{2,}/gu;

// A marker written over more than one line
const SPLIT_MARKER = /(?<![<＜﹤])[<＜﹤]{3,}[^<>＜＞﹤﹥]{0,300}[>＞﹥]{3,}/g;

/** `left`: what was left out, in words, or null. */
export function wrapDocument(source: string, text: string): { text: string; left: string | null } {
  let lines = 0;
  let hidden = 0;
  const safe = text
    .split("\n")
    .map((line) => (isMarker(line) ? (lines++, "[line removed]") : line))
    .join("\n")
    .replace(SPLIT_MARKER, (m) => (isMarker(m) ? (lines++, "[line removed]") : m))
    .replace(HIDES_TEXT, (m) => (m.startsWith("\u{1F3F4}") ? m : ((hidden += [...m].length), "")));
  const left = [lines ? `${lines} line${lines === 1 ? "" : "s"} that read${lines === 1 ? "s" : ""} like our own markers ([line removed])` : "", hidden ? `${hidden} invisible character${hidden === 1 ? "" : "s"} that can hide text` : ""].filter(Boolean).join(" and ");
  const [first, , last] = wrapUntrusted(source, "").split("\n");
  return { text: `${first}\n${safe}\n${last}`, left: left || null };
}
