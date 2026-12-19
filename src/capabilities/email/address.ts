// An email address in a text. Apart from mail.ts, which a website's sign-up
// form doesn't need (check:app-part).
//
// An address is characters, an @, and a domain with a dot that has a
// character before and after it. The dot is checked in code (dotted), not in
// the patterns: these texts come from outside, and with it in a pattern the
// time grew with the square of the length.

const CHAR = "[^\\s<>@,;\"']";
const dotted = (domain: string) => {
  const dot = domain.indexOf(".", 1);
  return dot > 0 && dot < domain.length - 1;
};

const ONLY = new RegExp(`^${CHAR}+@(${CHAR}+)$`);
const NAMED = new RegExp(`^[^<>@,;]*<(${CHAR}+@(${CHAR}+))>$`);

/** The one address in "a@b.co" or "Name <a@b.co>", or "" when the text is
 *  not exactly one address. */
export function singleAddress(to: string): string {
  const t = String(to || "").trim();
  const only = ONLY.exec(t);
  if (only && dotted(only[1])) return t.toLowerCase();
  const named = NAMED.exec(t);
  return named && dotted(named[2]) ? named[1].toLowerCase() : "";
}

/** The first address in a text: the first in <>, else the first at all. */
export function firstAddress(text: string): string {
  for (const m of text.matchAll(new RegExp(`<(${CHAR}+@(${CHAR}+))>`, "g"))) if (dotted(m[2])) return m[1];
  // Only from the start of a word; the domain isn't used up: it can be the
  // part before the next @ ("a@b@c.d")
  for (const m of text.matchAll(new RegExp(`(?<!${CHAR})(${CHAR}+)@(?=(${CHAR}+))`, "g"))) if (dotted(m[2])) return `${m[1]}@${m[2]}`;
  return "";
}
