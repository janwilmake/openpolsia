// The page of a one-time secret link (/mcp/secret/<token>, mcp-secret.ts):
// the founder opens the link their agent gave them and pastes the value of
// one secret, or the API token of a Claude routine (setRoutineTrigger). One
// password field and Save; the form posts to the same URL.
// No script, nothing from elsewhere; never framed, never cached, no
// referrer. The value is never put back into the page (also not after an
// error).

import { escapeHtml } from "../../platform/types";
import { DEFAULT_BRAND, type Brand } from "../../platform/brand";
import { instructionsHTML } from "./secret-instructions";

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
  /** The owner's address (the one signed in) */
  ownerEmail: string;
  /** The secret exists: saving replaces its value */
  replaces: boolean;
  minutesLeft: number;
  /** A routine's token link: the events it will start on (name: its trig_ id) */
  routineEvents?: string[];
  /** The secret's level when not the company's: "account" or "app <name>" */
  level?: string;
  /** Markdown the founder's AI wrote to help get the key (uploadSecretLink instructions) */
  instructions?: string;
  error?: string;
}

export function secretFormHTML(v: SecretFormView, brand: Brand = DEFAULT_BRAND): string {
  const name = escapeHtml(v.name);
  const left = Math.max(1, v.minutesLeft);
  if (v.routineEvents) {
    return page(
      "Claude routine token",
      `<h1 class="name">${name}</h1>
<p class="muted">The API token of this Claude routine, for ${escapeHtml(v.companyName)} (${escapeHtml(v.ownerEmail)}). It starts the routine on: ${escapeHtml(v.routineEvents.join(", "))}.</p>
${v.error ? `<div class="box">${escapeHtml(v.error)}</div>` : ""}
<form method="post">
<input type="password" name="value" aria-label="API token of ${name}" placeholder="sk-ant-oat01-..." autocomplete="off" autocapitalize="off" spellcheck="false" required autofocus>
<button type="submit">Save</button>
</form>
<p class="can">The token is on the routine's API trigger at claude.ai/code/routines (shown once; Regenerate makes a new one). This link works once, for ${left} more minute${left === 1 ? "" : "s"}. Nobody can read the token back: ${escapeHtml(brand.name)} only uses it to start this routine.</p>`
    );
  }
  // The AI's steps, marked as theirs, then our own line on where the value goes
  const steps = v.instructions ? instructionsHTML(v.instructions) : "";
  const where = v.level === "account" ? "your account" : `${v.level ? `${escapeHtml(v.level)} of ` : ""}${escapeHtml(v.companyName)}`;
  return page(
    `Secret ${v.name}`,
    `<h1 class="name">${name}</h1>
<p class="muted">${
      v.level === "account" ? `A secret of your account (${escapeHtml(v.ownerEmail)}), for every company you own` : `A secret for ${v.level ? `${escapeHtml(v.level)} of ` : ""}${escapeHtml(v.companyName)} (${escapeHtml(v.ownerEmail)})`
    }${v.replaces ? ". Saving replaces its current value" : ""}</p>
${
  steps
    ? `<div class="ai" role="note" aria-label="From your AI">
<p class="from">From your AI:</p>
${steps}
</div>
<p class="ours">What you paste below goes only to the secret ${name} of ${where} and is never shown again, also not to your AI.</p>
`
    : ""
}${v.error ? `<div class="box">${escapeHtml(v.error)}</div>` : ""}
<form method="post">
<input type="password" name="value" aria-label="Value of ${name}" placeholder="Value" autocomplete="off" autocapitalize="off" spellcheck="false" required autofocus>
<button type="submit">Save</button>
</form>
<p class="can">Works once, for ${left} more minute${left === 1 ? "" : "s"}. Nobody can read it back: apps and agents use it by name.</p>`
  );
}

/** Not signed in, or not as the owner: no form, a sign-in link that comes
 *  back here (?signin=1 starts Google's sign-in). */
export function secretSignInHTML(v: { companyName: string; signedInAs?: string; routine?: boolean }): string {
  return page(
    "Sign in",
    `<h1>Sign in</h1>
<p class="can">Sign in as the owner of ${escapeHtml(v.companyName)} to add this ${v.routine ? "routine's token" : "secret"}.${v.signedInAs ? ` You're signed in as ${escapeHtml(v.signedInAs)}.` : ""}</p>
<p class="can"><a href="?signin=1">Sign in</a></p>`
  );
}

/** A page with one line: saved, used, expired, unknown or refused. back:
 *  a page of ours to go on from */
export function secretStateHTML(title: string, line: string, back?: string | null): string {
  return page(title, `<h1>${escapeHtml(title)}</h1><p class="can">${escapeHtml(line)}</p>${back ? `<p class="can"><a href="${escapeHtml(back)}">Go back</a></p>` : ""}`);
}
