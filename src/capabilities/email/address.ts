// An email address in a text. Apart from mail.ts, which a website's sign-up
// form doesn't need (check:app-part).

export const ADDR = "[^\\s<>@,;\"']+@[^\\s<>@,;\"']+\\.[^\\s<>@,;\"']+";

/** The one address in "a@b.co" or "Name <a@b.co>", or "" when the text is
 *  not exactly one address. */
export function singleAddress(to: string): string {
  const t = String(to || "").trim();
  const m = t.match(new RegExp(`^(${ADDR})$`)) || t.match(new RegExp(`^[^<>@,;]*<(${ADDR})>$`));
  return m ? m[1].toLowerCase() : "";
}
