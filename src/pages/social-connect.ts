// The pages of a connectSocial link (/connect/<network>/<token>,
// social-connect.ts). LinkedIn, X and TikTok have none: the link goes
// straight to the network's sign-in. Bluesky's: the founder, signed in as
// the company's owner, types a handle and an app password; then one line:
// connected, or why not. Signed in as someone else: a line saying so, with
// a sign-in link back here. The secret link pages' look and headers
// (pages/mcp-secret.ts): no script, nothing from elsewhere, never framed or
// cached, no referrer; the form posts back to the same URL. A password is
// never put back into the page.
import { escapeHtml } from "../types";
import { page } from "./mcp-secret";

export interface ConnectView {
  label: string;
  companyName: string;
  ownerEmail: string;
  minutesLeft: number;
  /** The handle typed before an error (never the password) */
  handle?: string;
  error?: string;
}

/** Bluesky's form: a handle and an app password. */
export function connectFormHTML(v: ConnectView): string {
  const left = Math.max(1, v.minutesLeft);
  return page(
    `Connect ${v.label}`,
    `<h1>Connect ${escapeHtml(v.label)}</h1>
<p class="muted">For ${escapeHtml(v.companyName)} (${escapeHtml(v.ownerEmail)}). Posts go out only when you approve them.</p>
${v.error ? `<div class="box">${escapeHtml(v.error)}</div>` : ""}
<form method="post">
<input type="text" name="handle" aria-label="Bluesky handle" placeholder="you.bsky.social" value="${escapeHtml(v.handle || "")}" autocomplete="username" autocapitalize="off" spellcheck="false" required autofocus>
<input type="password" name="password" aria-label="App password" placeholder="App password: xxxx-xxxx-xxxx-xxxx" autocomplete="off" autocapitalize="off" spellcheck="false" required>
<button type="submit">Connect</button>
</form>
<p class="can">An app password, never your own: Bluesky → Settings → Privacy and security → App passwords. Works once, for ${left} more minute${left === 1 ? "" : "s"}.</p>`
  );
}

/** Not signed in, or not as the owner: a sign-in link that comes back here. */
export function connectSignInHTML(v: { label: string; companyName: string; signedInAs?: string }): string {
  return page(
    "Sign in",
    `<h1>Sign in</h1>
<p class="can">Sign in as the owner of ${escapeHtml(v.companyName)} to connect ${escapeHtml(v.label)}.${v.signedInAs ? ` You're signed in as ${escapeHtml(v.signedInAs)}.` : ""}</p>
<p class="can"><a href="?signin=1">Sign in with Google</a></p>`
  );
}
