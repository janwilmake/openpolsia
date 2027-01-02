// The pages of a connectSocial link (/connect/<network>/<token>,
// social-connect.ts). LinkedIn, X, TikTok, Threads, Instagram and Facebook
// have none: the link goes straight to the network's sign-in. Bluesky's:
// the founder, signed in as the company's owner, types a handle and an app
// password; Mastodon's: they type their server, and go on to its sign-in;
// Facebook and a LinkedIn company page, when the founder manages several
// Pages: after the sign-in, they pick the company's; then one line:
// connected, or why not. Each names the company the account goes to:
// "Connect X to Acme", "Connected @acme_hq (X) to Acme" (or that it was
// connected to it already).
// A personal account (social/personal.ts) goes to the person, not to a
// company: whoseHTML says who can use it and how that ends, before the
// button, and asks whose it is where it can be either.
// Signed in as someone else: a line saying so, with a sign-in link back
// here. The secret link pages' look and headers (pages/mcp-secret.ts): no
// script, nothing from elsewhere, never framed or cached, no referrer; the
// forms post back to our own site. A password is never put back into the
// page.
import { escapeHtml } from "../../../platform/types";
import { page } from "../../../mcp/pages/mcp-secret";
import { SHARED_ENDS, SHARED_WITH } from "../personal";
import { xPriceLine, xSharePriceLine } from "../x-price";

/** "Connect X to Acme": the network and the company the account goes to
 *  (null: the person's own) */
const connectTitle = (label: string, companyName: string | null) => (companyName === null ? `Connect your ${label}` : `Connect ${label} to ${companyName}`);
export const connectHead = (label: string, companyName: string | null) => `<h1>${escapeHtml(connectTitle(label, companyName))}</h1>`;

/** Before the network's sign-in: a personal account, and who can use it
 *  then; companyName: it may be the company's own instead, so it asks */
export function whoseHTML(v: { label: string; companyName: string | null; error?: string }): string {
  const own = v.label === "TikTok" ? " But a post goes out on it only when you approve it yourself." : "";
  const mine = (button: string) => `<p class="can" style="margin-top:0">${SHARED_WITH}${own} ${SHARED_ENDS}</p>
<p><button type="submit" name="whose" value="mine">${button}</button></p>`;
  const top = `${v.label === "X" ? `<p class="muted">${xPriceLine()}.</p>` : ""}${v.error ? `<div class="box">${escapeHtml(v.error)}</div>` : ""}`;
  if (v.companyName === null) return page(connectTitle(v.label, null), `${connectHead(v.label, null)}\n${top}<form method="post" style="margin-top:20px">${mine("Connect")}</form>`);
  const name = escapeHtml(v.companyName);
  const h = `Whose ${v.label} account is it?`;
  const card = 'style="border:1px solid var(--line);border-radius:8px;padding:16px 16px 0;margin:16px 0 0"';
  return page(
    h,
    `<h1>${escapeHtml(h)}</h1>
${top}<form method="post"><div ${card}>${mine("Mine")}</div>
<div ${card}><p class="can" style="margin-top:0">Only ${name} uses it.</p>
<p><button type="submit" name="whose" value="company">${name}'s</button></p></div></form>`
  );
}

export interface ConnectView {
  label: string;
  /** null: the person's own account (who can use it is said above the form) */
  companyName: string | null;
  /** A colleague connecting through an invite (social-team.ts) */
  colleague?: boolean;
  /** Someone connecting the company's account through a social link (social-link.ts) */
  contributor?: boolean;
  minutesLeft: number;
  /** The handle typed before an error (never the password) */
  handle?: string;
  error?: string;
}

/** The answer whoseHTML got, sent along with the form */
const whoseField = (v: Pick<ConnectView, "companyName" | "colleague" | "contributor">) => (v.colleague || v.contributor ? "" : `<input type="hidden" name="whose" value="${v.companyName === null ? "mine" : "company"}">`);

/** Bluesky's form: a handle and an app password. */
export function connectFormHTML(v: ConnectView): string {
  const left = Math.max(1, v.minutesLeft);
  return page(
    connectTitle(v.label, v.companyName),
    `${connectHead(v.label, v.companyName)}
<p class="muted">${v.companyName === null ? `${SHARED_WITH} ${SHARED_ENDS}` : `Posts go out only when ${v.contributor ? "the company owner approves them" : v.colleague ? "you or the company owner approve them" : "you approve them"}.`}</p>
${v.error ? `<div class="box">${escapeHtml(v.error)}</div>` : ""}
<form method="post">${whoseField(v)}
<input type="text" name="handle" aria-label="Bluesky handle" placeholder="you.bsky.social" value="${escapeHtml(v.handle || "")}" autocomplete="username" autocapitalize="off" spellcheck="false" required autofocus>
<input type="password" name="password" aria-label="App password" placeholder="App password: xxxx-xxxx-xxxx-xxxx" autocomplete="off" autocapitalize="off" spellcheck="false" required>
<button type="submit">Connect</button>
</form>
<p class="can">An app password, never your own: Bluesky → Settings → Privacy and security → App passwords.${v.companyName === null ? "" : ` To get DMs in the inbox, turn on "Allow access to your direct messages" there.`} Works once, for ${left} more minute${left === 1 ? "" : "s"}.</p>`
  );
}

/** Mastodon's form: the founder's server. */
export function mastodonFormHTML(v: Omit<ConnectView, "handle"> & { instance?: string }): string {
  const left = Math.max(1, v.minutesLeft);
  return page(
    connectTitle(v.label, v.companyName),
    `${connectHead(v.label, v.companyName)}
<p class="muted">${v.companyName === null ? `${SHARED_WITH} ${SHARED_ENDS}` : `Posts go out only when ${v.contributor ? "the company owner approves them" : v.colleague ? "you or the company owner approve them" : "you approve them"}.`}</p>
${v.error ? `<div class="box">${escapeHtml(v.error)}</div>` : ""}
<form method="post">${whoseField(v)}
<input type="text" name="instance" aria-label="Mastodon server" placeholder="mastodon.social" value="${escapeHtml(v.instance || "")}" autocomplete="url" autocapitalize="off" spellcheck="false" required autofocus>
<button type="submit">Sign in there</button>
</form>
<p class="can">Your server's address, as in @you@<b>mastodon.social</b>. Works once, for ${left} more minute${left === 1 ? "" : "s"}.</p>`
  );
}

/** Facebook or a LinkedIn company page: the Pages the founder may post on;
 *  they pick the company's (Pinterest: the board, what "board"; Google
 *  Business Profile: the location, what "location"). Names are
 *  the network's (outside text): escaped. */
export function pagePickerHTML(v: { label: string; action: string; companyName: string | null; pages: { id: string; name: string }[]; choice: string; minutes: number; what?: "Page" | "board" | "location" | "account" }): string {
  const what = v.what || "Page";
  const options = v.pages
    .map(
      (p, i) =>
        `<label style="display:block;margin:0 0 8px"><input type="radio" name="page" value="${escapeHtml(p.id)}"${i === 0 ? " checked" : ""}> ${escapeHtml(p.name)}</label>`
    )
    .join("\n");
  return page(
    v.companyName === null ? `Pick your ${what}` : `Pick the ${what} for ${v.companyName}`,
    `<h1>${v.companyName === null ? `Pick your ${what}` : `Pick the ${what} for ${escapeHtml(v.companyName)}`}</h1>
<p class="muted">Posts you approve go out on this ${escapeHtml(v.label)} ${what}.</p>
<form method="post" action="${escapeHtml(v.action)}">
<input type="hidden" name="choice" value="${escapeHtml(v.choice)}">
${options}
<button type="submit">Connect this ${what}</button>
</form>
<p class="can">Works once, for ${v.minutes} minutes.</p>`
  );
}

/** Not signed in, or not as the owner: a sign-in link that comes back here. */
export function connectSignInHTML(v: { label: string; companyName: string | null; signedInAs?: string }): string {
  return page(
    "Sign in",
    `${connectHead(v.label, v.companyName)}
<p class="can">${v.companyName === null ? "Sign in as the person this link was made for" : `Sign in as the owner of ${escapeHtml(v.companyName)}`} to connect ${escapeHtml(v.label)}.${v.signedInAs ? ` You're signed in as ${escapeHtml(v.signedInAs)}.` : ""}</p>
<p class="can"><a href="?signin=1">Sign in</a></p>`
  );
}

/** The end of a sign-in: which account went to which company. who:
 *  "@handle" or the account's name (the network's words: escaped); again:
 *  it was connected there already (its sign-in renewed); companyName null:
 *  to their own account; then the rest of the line. */
export function connectedHTML(v: { label: string; companyName: string | null; who: string; again: boolean; rest: string; /** Their own account's key, when some company of theirs hasn't its comments and messages (inbox-share.ts) */ share?: string }): string {
  const account = v.who ? `<b>${escapeHtml(v.who)}</b> (${escapeHtml(v.label)})` : escapeHtml(v.label);
  const company = v.companyName === null ? "your account" : `<b>${escapeHtml(v.companyName)}</b>`;
  const title = v.again ? "Already connected" : "Connected";
  return page(
    `${title} to ${v.companyName ?? "your account"}`,
    `<h1>${title}</h1>
<p class="can">${v.again ? `${account} was connected to ${company} already. Its sign-in is renewed.` : `Connected ${account} to ${company}.`} ${escapeHtml(v.rest)}</p>${v.share ? `
<form method="post" action="/api/account/socials"><input type="hidden" name="key" value="${escapeHtml(v.share)}"><input type="hidden" name="company" value="all">
<p class="can">Want its comments and messages in the inbox of all your companies? Everyone in them, and their AIs, can read them then. An answer goes out only on your own yes, as an admin or the owner there.${v.label === "X" ? ` ${xSharePriceLine()}` : ""}</p>
<p><button type="submit" name="share" value="on">Share with all my companies</button></p></form>` : ""}`
  );
}
