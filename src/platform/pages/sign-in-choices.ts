// The ways to sign in, one arrangement for all of them: Google as the one
// big button; under "Other" (<details>: no script) an emailed link and
// Microsoft; then the line that signing in accepts the terms, and next to
// it the emails after sign-up with its box (mailLine). One form, so the box
// goes with whichever button is pressed, without a script: Google and
// Microsoft skip the address's check (formnovalidate); Enter in the address
// is the email's button (the first, hidden one). The sign-in
// page (mcp-consent.ts signInPageHTML), its step in "Get started"
// (start-pages.ts signInStepHTML) and the window on the home page and the
// door pages (join.ts). Plain same-origin forms to /sign-in (sign-in.ts).
// Google and Microsoft in their own buttons, as their branding guides draw
// them (Google: white, #747775 line, #1F1F1F text, the four-colour G;
// Microsoft: white, #8C8C8C line, #5E5E5E text, the four squares), light in
// both modes. (No server imports: the static pages are built with it.)
import { agreeHTML, fill, stringsOf, type Lang } from "../strings";
import { escapeHtml } from "../types";

/** Google's "G" (its sign-in branding guide), as drawn there */
export const GOOGLE_G =
  '<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';

/** Microsoft's four squares (its sign-in branding guide) */
export const MICROSOFT_LOGO =
  '<svg viewBox="0 0 21 21" aria-hidden="true"><rect x="1" y="1" width="9" height="9" fill="#F25022"/><rect x="11" y="1" width="9" height="9" fill="#7FBA00"/><rect x="1" y="11" width="9" height="9" fill="#00A4EF"/><rect x="11" y="11" width="9" height="9" fill="#FFB900"/></svg>';

/** In a form under the line about the terms (agreeHTML): sent only by a
 *  page that showed it, so a page from before it, or a button elsewhere,
 *  never counts as accepting (sign-in.ts, mcp-members.ts handoverPage). */
export const AGREED = "agreed";
export const AGREED_FIELD = `<input type="hidden" name="${AGREED}" value="1">`;

/** The emails after sign-up (mail-steps.ts): MAIL_LINE says the form
 *  showed the line, in which language; MAIL_NO is its box, ticked for no */
export const MAIL_LINE = "mail_line";
export const MAIL_NO = "mail_no";

/** "We email you your next step ... No thanks" in a language and a brand
 *  (its name: a page put through brandText says OpenPolsia); no: the box
 *  ticked already (a no said before: never a yes on someone's behalf) */
export function mailLineHTML(lang: Lang, brand = "OpenPolsia", no = false): string {
  const s = stringsOf(lang).signIn;
  return `<p class="agree mail-line"><input type="hidden" name="${MAIL_LINE}" value="${lang}">${escapeHtml(fill(s.mailLine, { brand }))} <label><input type="checkbox" name="${MAIL_NO}" value="1"${no ? " checked" : ""}>${escapeHtml(s.mailNo)}</label></p>`;
}

/** The same as people saw it, as text (stored with their choice) */
export function mailLineText(lang: Lang, brand: string): string {
  const s = stringsOf(lang).signIn;
  return `${fill(s.mailLine, { brand })} [ ] ${s.mailNo}`;
}

/** In the email form when that address was typed in the home page's website
 *  field (join.ts): counted, no address (sign-in.ts) */
export const FROM_FIELD = "field";

export interface SignInChoices {
  lang: Lang;
  action: string;
  /** Where to go after, already checked (sign-in.ts safeNext) */
  next: string;
  /** Microsoft is on (auth.ts microsoftOn); "block": decided when served (withMicrosoft) */
  microsoft: boolean | "block";
  /** Another account asked for (switch=1): Google shows its account chooser */
  chooseAccount?: boolean;
  /** An address typed before: Other is open with it */
  email?: string;
  /** What is wrong with it */
  emailError?: string;
  /** Other is open */
  open?: boolean;
  /** It was typed in the website field (FROM_FIELD) */
  fromField?: boolean;
  /** The brand's name in the line about emails; none: OpenPolsia (pages put through brandText) */
  brand?: string;
}

export function signInChoices(v: SignInChoices): string {
  const s = stringsOf(v.lang).signIn;
  const e = escapeHtml;
  const hidden = `<input type="hidden" name="next" value="${e(v.next)}">${v.chooseAccount ? `<input type="hidden" name="switch" value="1">` : ""}${AGREED_FIELD}`;
  const button = (via: "google" | "microsoft", mark: string, label: string) => `<div class="idp"><button type="submit" class="${via}" name="via" value="${via}" formnovalidate>${mark}<span>${e(label)}</span></button></div>`;
  const ms = button("microsoft", MICROSOFT_LOGO, s.microsoft);
  return `<form method="post" action="${e(v.action)}" class="choices">${hidden}<button type="submit" name="via" value="email" class="enter" tabindex="-1" aria-hidden="true"></button>
${button("google", GOOGLE_G, s.google)}
<details class="other"${v.open || v.email !== undefined ? " open" : ""}><summary>${e(s.other)}</summary>
<div class="mail">${v.fromField ? `<input type="hidden" name="${FROM_FIELD}" value="email">` : ""}<input type="email" name="email" required maxlength="254" autocomplete="email" placeholder="you@example.com" aria-label="${e(s.emailLabel)}" value="${e(v.email ?? "")}"${v.emailError ? ' aria-invalid="true" aria-describedby="mail-err"' : ""}><button type="submit" name="via" value="email">${e(s.send)}</button>${v.emailError ? `<p class="mail-err" id="mail-err" role="alert">${e(v.emailError)}</p>` : ""}</div>
${v.microsoft === "block" ? `<!--if:microsoft-->${ms}<!--/if:microsoft-->` : v.microsoft ? ms : ""}</details>
<p class="agree">${agreeHTML(v.lang, s.agree)}</p>
${mailLineHTML(v.lang, v.brand)}</form>`;
}

/** A page built once, served with Microsoft's button or without (microsoft: "block") */
export const withMicrosoft = (html: string, on: boolean): string => (on ? html.replace(/<!--\/?if:microsoft-->/g, "") : html.replace(/<!--if:microsoft-->[\s\S]*?<!--\/if:microsoft-->/g, ""));

/** Its look (needs --ink, --muted, --rule and --forest) */
export const SIGN_IN_CHOICES_CSS = `
.choices{position:relative;margin:0}
.choices .enter{position:absolute;width:1px;height:1px;padding:0;margin:-1px;border:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.idp,.mail{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
.idp button{position:relative;display:flex;align-items:center;justify-content:center;width:100%;min-height:52px;padding:8px 48px;border-radius:999px;background:#fff;font-family:inherit;font-size:16px;font-weight:600;line-height:1.25;letter-spacing:.1px;cursor:pointer;transition:background-color .15s,box-shadow .15s}
.idp button svg{position:absolute;left:18px;top:50%;width:21px;height:21px;transform:translateY(-50%)}
.idp .google{border:1px solid #747775;color:#1f1f1f}
.idp .microsoft{border:1px solid #8c8c8c;color:#5e5e5e;min-height:46px;font-size:15px}
.idp button:hover{background:#f6f7f8;box-shadow:0 1px 3px rgba(60,64,67,.25)}
.idp button:active{background:#eef0f2}
.other{margin-top:8px}
.other summary{list-style:none;width:max-content;max-width:100%;margin:0 auto;padding:8px 14px;cursor:pointer;text-align:center;color:var(--muted);font-size:15px;text-decoration:underline;text-decoration-color:var(--rule);text-underline-offset:4px;border-radius:8px}
.other summary::-webkit-details-marker{display:none}
.other summary:hover{color:var(--ink)}
.other .idp{margin-top:10px}
.mail{display:flex;flex-wrap:wrap;gap:8px;margin-top:6px}
.mail input[type=email]{flex:1 1 170px;min-width:0;font:inherit;font-size:16px;height:46px;padding:0 16px;border:1px solid var(--rule);border-radius:999px;background:transparent;color:var(--ink)}
.mail button{flex:1 0 auto;font:inherit;font-weight:600;font-size:15px;height:46px;padding:0 18px;border:1px solid var(--rule);border-radius:999px;background:transparent;color:var(--ink);cursor:pointer}
.mail button:hover{border-color:var(--muted)}
.mail-err{flex:1 0 100%;margin:0;font-size:14px;color:#a3261c}
@media (prefers-color-scheme:dark){.mail-err{color:#ff9d92}}
.idp button:focus-visible,.mail button:focus-visible,.mail input:focus-visible,.other summary:focus-visible{outline:2px solid var(--forest);outline-offset:2px}
.agree{color:var(--muted);font-size:12.5px;line-height:1.45;text-align:center;margin:14px 0 0}
.agree a{color:inherit;text-underline-offset:3px}
.mail-line{margin-top:6px}
.mail-line label{white-space:nowrap;cursor:pointer}
.mail-line input{width:13px;height:13px;margin:0 4px 0 2px;vertical-align:-2px;accent-color:var(--forest)}`;
