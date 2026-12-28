/** Text as people see it: without the characters that hide something in it or
 *  turn it around (direction marks, zero-width ones, Unicode's tag characters,
 *  control characters and the like). A joiner or an emoji style stays only
 *  inside an emoji, so a family stays one emoji; the flags of England, Scotland
 *  and Wales, which are made of tag characters, become a black flag. */
export const visible = (s: string): string =>
  s
    .replace(/[\u000b\u000c\u0085\u2028\u2029]/g, "\n")
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0e\ufeff\uffa0\ufff0-\ufffb\u{e0000}-\u{e0fff}]/gu, "")
    .replace(/(?<![\p{Extended_Pictographic}\d#*])\ufe0f/gu, "")
    .replace(/(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])\u200d|\u200d(?!\p{Extended_Pictographic})/gu, "");
