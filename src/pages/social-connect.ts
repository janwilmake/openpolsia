// The pages of a connectSocial link (/connect/<network>/<token>,
// social-connect.ts): the founder, signed in as the company's owner,
// continues to the network's sign-in (LinkedIn, X, Threads, Instagram,
// Facebook) or types a Bluesky handle and app password; Facebook with
// several Pages: picks one; then one line: connected, or why not. The
// secret link pages' look and headers (pages/mcp-secret.ts): no script,
// nothing from elsewhere, never framed or cached, no referrer; the form
// posts back to the same URL. A password is never put back into the page.
import { escapeHtml } from "../types";
import { page } from "./mcp-secret";

export interface ConnectView {
  /** linkedin, x, bluesky, threads, instagram, facebook */
  network: string;
  label: string;
  companyName: string;
  ownerEmail: string;
  minutesLeft: number;
  /** Bluesky: the handle typed before an error (never the password) */
  handle?: string;
  error?: string;
}

export function connectFormHTML(v: ConnectView): string {
  const left = Math.max(1, v.minutesLeft);
  const label = escapeHtml(v.label);
  const head = `<h1>Connect ${label}</h1>
<p class="muted">For ${escapeHtml(v.companyName)} (${escapeHtml(v.ownerEmail)}). Posts go out only when you approve them.</p>
${v.error ? `<div class="box">${escapeHtml(v.error)}</div>` : ""}`;
  if (v.network === "bluesky") {
    return page(
      "Connect Bluesky",
      `${head}
<form method="post">
<input type="text" name="handle" aria-label="Bluesky handle" placeholder="you.bsky.social" value="${escapeHtml(v.handle || "")}" autocomplete="username" autocapitalize="off" spellcheck="false" required autofocus>
<input type="password" name="password" aria-label="App password" placeholder="App password: xxxx-xxxx-xxxx-xxxx" autocomplete="off" autocapitalize="off" spellcheck="false" required>
<button type="submit">Connect</button>
</form>
<p class="can">An app password, never your own: Bluesky → Settings → Privacy and security → App passwords. Works once, for ${left} more minute${left === 1 ? "" : "s"}.</p>`
    );
  }
  const hint = HINTS[v.network] ? `<p class="can">${HINTS[v.network]}</p>` : "";
  return page(
    `Connect ${v.label}`,
    `${head}
<form method="post"><button type="submit">Continue to ${label}</button></form>
${hint}<p class="can">Works once, for ${left} more minute${left === 1 ? "" : "s"}.</p>`
  );
}

const HINTS: Record<string, string> = {
  instagram: "A professional Instagram account (business or creator).",
  facebook: "Allow posting, then pick the company&#39;s Page."
};

/** Facebook: the Pages the founder may post on; they pick the company's.
 *  Page names are Facebook's (outside text): escaped. */
export function pagePickerHTML(v: { companyName: string; pages: { id: string; name: string }[]; choice: string; minutes: number }): string {
  const options = v.pages
    .map(
      (p, i) =>
        `<label style="display:block;margin:0 0 8px"><input type="radio" name="page" value="${escapeHtml(p.id)}"${i === 0 ? " checked" : ""}> ${escapeHtml(p.name)}</label>`
    )
    .join("\n");
  return page(
    "Pick the Page",
    `<h1>Pick the Page</h1>
<p class="muted">For ${escapeHtml(v.companyName)}. Posts you approve go out on this Page.</p>
<form method="post" action="/connect/facebook/pick">
<input type="hidden" name="choice" value="${escapeHtml(v.choice)}">
${options}
<button type="submit">Connect this Page</button>
</form>
<p class="can">Works once, for ${v.minutes} minutes.</p>`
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
