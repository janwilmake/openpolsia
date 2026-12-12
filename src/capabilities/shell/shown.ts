// Text from outside as it is stored, between wrapUntrusted's markers.
// cards.ts cleanUntrusted is for text that is only read (an email): it
// rewrites ">>>", "™" and "…", and an AI that edits a file would write that
// back. Here only two things differ from the file, and both show:
//
//   a line that reads as a marker    [line removed]
//   a hidden character               <U+200B>
import { cleanUntrusted, wrapUntrusted } from "../../platform/cards";

const HIDDEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f\u20e3]$/u;
const EMOJI_NEXT = /^[\p{Extended_Pictographic}\u20e3]/u;
/** Scripts that write words with a joiner */
const JOINS = /[\p{Script=Arabic}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Mongolian}]$/u;

export function storedText(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      // (plain ASCII hides nothing)
      const marker = cleanUntrusted(line) === "[line removed]";
      if (marker) return "[line removed]";
      // eslint-disable-next-line no-control-regex
      if (/^[\x00-\x7f]*$/.test(line)) return line;
      return line.replace(HIDDEN, (ch, at: number) => {
        const before = line.slice(Math.max(0, at - 2), at);
        const after = line.slice(at + ch.length, at + ch.length + 2);
        if (ch === "\ufe0f" || ch === "\ufe0e") if (/[\p{Emoji}]$/u.test(before)) return ch;
        if (ch === "\u200d" && EMOJI.test(before) && EMOJI_NEXT.test(after)) return ch;
        if ((ch === "\u200d" || ch === "\u200c") && JOINS.test(before)) return ch;
        return `<U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`;
      });
    })
    .join("\n");
}

/** wrapUntrusted, with the text as it is stored. */
export function wrapStored(source: string, text: string): string {
  const [first, , last] = wrapUntrusted(source, "").split("\n");
  return `${first}\n${storedText(text)}\n${last}`;
}
