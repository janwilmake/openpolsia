// The page of a one-time secret link (/mcp/secret/<token>, mcp-secret.ts):
// the founder opens the link their agent gave them and pastes the value of
// one secret; an open link's page (openSecretFormHTML) is for someone
// without an account. One
// password field and Save; the form posts to the same URL.
// No script, nothing from elsewhere; never framed, never cached, no
// referrer. The value is never put back into the page (also not after an
// error).

import { escapeHtml } from "../../platform/types";
import { cleanInstructions, instructionsHTML } from "./secret-instructions";

// The consent page's look (pages/mcp-consent.ts), with a text field
const STYLE = `
  :root { --bg: #fff; --fg: #111; --muted: #666; --line: #ddd; --warn: #fff6e0; --warn-line: #f0c36d; }
  @media (prefers-color-scheme: dark) { :root { --bg: #121212; --fg: #e6e6e6; --muted: #999; --line: #333; --warn: #2a2414; --warn-line: #8a6d2b; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; }
  main { max-width: 480px; margin: 0 auto; padding: 40px 16px; }
  h1 { font-family: Georgia, "Times New Roman", serif; font-size: 24px; margin: 0 0 4px; word-break: break-word; }
  h1.name { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 20px; word-break: break-all; }
  .muted { color: var(--muted); font-size: 14px; margin: 0 0 20px; }
  .can { color: var(--muted); font-size: 14px; margin: 16px 0 0; }
  input[type="password"], input[type="text"] { width: 100%; font: inherit; font-size: 15px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; margin: 0 0 12px; }
  button { font: inherit; font-size: 14px; padding: 8px 16px; border: 1px solid var(--fg); border-radius: 6px; background: var(--fg); color: var(--bg); cursor: pointer; }
  a { color: inherit; }
  .box { border: 1px solid var(--warn-line); background: var(--warn); border-radius: 8px; padding: 10px 12px; margin: 0 0 16px; font-size: 14px; }
  .ai { border: 1px dashed var(--line); border-left: 3px solid var(--muted); border-radius: 6px; padding: 8px 12px; margin: 0 0 8px; font-size: 14px; overflow-wrap: anywhere; }
  .ai .from { color: var(--muted); font-size: 13px; font-style: italic; margin: 0 0 4px; }
  .ai p, .ai ol, .ai ul { margin: 0 0 6px; }
  .ai ol, .ai ul { padding-left: 20px; }
  .ai strong { font-weight: 600; }
  .ai code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
  .ai .host { color: inherit; font-weight: 600; }
  .ours { color: var(--muted); font-size: 14px; margin: 0 0 16px; }`;

/** Headers of every page here: the consent page's, and the form may only
 *  post back here. */
export const SECRET_PAGE_HEADERS = {
  "Content-Type": "text/html;charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow"
};

/** form-action of a page whose form posts to us and whose answer sends the
 *  browser on to a network's own sign-in (an invite, a social link,
 *  Mastodon's server): the browser checks form-action on every redirect
 *  after the post, and a network may go on to a host of its own (a country
 *  or login site), so any https site. */
export const NETWORK_FORM_ACTION = "form-action 'self' https:";
export const NETWORK_FORM_HEADERS = {
  ...SECRET_PAGE_HEADERS,
  "Content-Security-Policy": SECRET_PAGE_HEADERS["Content-Security-Policy"].replace("form-action 'self'", NETWORK_FORM_ACTION)
};

/** A page in this look (also the connect pages: pages/social-connect.ts) */
export function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

export interface SecretFormView {
  name: string;
  companyName: string;
  /** The address of who is signed in */
  email: string;
  /** The secret exists: saving replaces its value */
  replaces: boolean;
  minutesLeft: number;
  /** The secret's level when not the company's: "account" or "app <name>" */
  level?: string;
  /** Markdown the founder's AI wrote to help get the key (uploadSecretLink instructions) */
  instructions?: string;
  /** Whose AI wrote them, when that isn't the one signed in */
  stepsBy?: string;
  error?: string;
}

/** The field and Save; the form posts to the page's own address */
const field = (name: string) => `<form method="post">
<input type="password" name="value" aria-label="Value of ${name}" placeholder="Value" autocomplete="off" autocapitalize="off" spellcheck="false" required autofocus>
<button type="submit">Save</button>
</form>`;
const stepsBox = (from: string, steps: string) => `<div class="ai" role="note" aria-label="${escapeHtml(from)}">
<p class="from">${escapeHtml(from)}:</p>
${steps}
</div>`;
const errorBox = (error?: string) => (error ? `<div class="box">${escapeHtml(error)}</div>` : "");

export function secretFormHTML(v: SecretFormView): string {
  const name = escapeHtml(v.name);
  const left = Math.max(1, v.minutesLeft);
  // The AI's steps, marked as theirs, then our own line on where the value goes
  const steps = v.instructions ? instructionsHTML(v.instructions) : "";
  const where = v.level === "account" ? "your account" : `${v.level ? `${escapeHtml(v.level)} of ` : ""}${escapeHtml(v.companyName)}`;
  return page(
    `Secret ${v.name}`,
    `<h1 class="name">${name}</h1>
<p class="muted">${
      v.level === "account" ? `A secret of your account (${escapeHtml(v.email)}), for every company you own` : `A secret for ${v.level ? `${escapeHtml(v.level)} of ` : ""}${escapeHtml(v.companyName)} (${escapeHtml(v.email)})`
    }${v.replaces ? ". Saving replaces its current value" : ""}</p>
${
  steps
    ? `${stepsBox(v.stepsBy ? `From the AI of ${v.stepsBy}` : "From your AI", steps)}
<p class="ours">What you paste below goes only to the secret ${name} of ${where} and is never shown again, also not to ${v.stepsBy ? "an" : "your"} AI.</p>
`
    : ""
}${errorBox(v.error)}
${field(name)}
<p class="can">Works once, for ${left} more minute${left === 1 ? "" : "s"}. Nobody can read it back: apps and agents use it by name.</p>`
  );
}

/** Characters that aren't seen or turn the text around, out of a name that a
 *  stranger reads (as cleanInstructions does for the steps) */
const plainName = (s: string) => cleanInstructions(s).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").replace(/\s+/g, " ").trim().slice(0, 100);

/** An open link's page: whoever has it needn't have an account, and we can't
 *  vouch for who sent it. So: where the key goes, who can use it then, that
 *  the company isn't us and chose its name itself, and only when they know
 *  the sender. Nobody's address, nothing about other
 *  secrets or whether one exists. */
export function openSecretFormHTML(v: { name: string; companyName: string; /** Our name on this site (brand.ts) */ site: string; level?: string; minutesLeft: number; instructions?: string; error?: string }): string {
  const name = escapeHtml(v.name);
  const company = escapeHtml(plainName(v.companyName) || "a company");
  const site = escapeHtml(v.site);
  const left = Math.max(1, v.minutesLeft);
  const time = left >= 120 ? `${Math.floor(left / 60)} more hours` : `${left} more minute${left === 1 ? "" : "s"}`;
  const steps = v.instructions ? instructionsHTML(v.instructions) : "";
  return page(
    `Secret ${v.name}`,
    `<h1 class="name">${name}</h1>
<p class="muted">A secret for ${v.level ? `${escapeHtml(v.level)} of ` : ""}<strong>${company}</strong></p>
<div class="box">The key you paste goes to <strong>${company}</strong>: its team and apps can then use it. That is a customer of ${site}, not ${site} itself, and we don't check its name. Continue only if you know who sent you this link.</div>
${steps ? stepsBox("From whoever made this link", steps) + "\n" : ""}${errorBox(v.error)}
${field(name)}
<p class="can">Works once, for ${time}. Nobody can read the key back here.</p>`
  );
}

/** Not signed in, or not as someone who may use the link: no form, a
 *  sign-in link that comes back here (?signin=1 starts Google's sign-in).
 *  who: whom it takes: the owner (an account secret), the owner and admins,
 *  or also the member who made it. */
export function secretSignInHTML(v: { companyName: string; who: "owner" | "admin" | "member"; signedInAs?: string }): string {
  const company = escapeHtml(v.companyName);
  const as = v.who === "owner" ? `as the owner of ${company}` : `as the owner or an admin of ${company}${v.who === "member" ? ", or with the account whose AI made this link," : ""}`;
  return page(
    "Sign in",
    `<h1>Sign in</h1>
<p class="can">Sign in ${as} to add this secret.${v.signedInAs ? ` You're signed in as ${escapeHtml(v.signedInAs)}.` : ""}</p>
<p class="can"><a href="?signin=1">Sign in</a></p>`
  );
}

/** A page with one line: saved, used, expired, unknown or refused. back:
 *  a page of ours to go on from */
export function secretStateHTML(title: string, line: string, back?: string | null): string {
  return page(title, `<h1>${escapeHtml(title)}</h1><p class="can">${escapeHtml(line)}</p>${back ? `<p class="can"><a href="${escapeHtml(back)}">Go back</a></p>` : ""}`);
}
