// The menu at the top of every signed-in page: the brand (to /, the landing),
// Companies, Billing, and at the right a bell to Approvals (with how many
// wait; none: no number) and one item: the founder's picture (on the pages that pass it: avatar) and
// name, a <details> that opens their email, Account (the connected agents,
// export, delete: pages/account-pages.ts) and Log out (a form POST to
// /sign-out, same origin only: worker.ts isCrossSiteWrite). One line on
// a desktop; on a phone the links get a row of their own (scrolling
// sideways if they must). The site's look (public/pricing.html: ink,
// muted, the forest green; light or dark with the system), in class names
// and variables of its own, so it sits the same on pages with other styles
// (the billing page, the domain pages). Links and one form, no script: it
// works under the billing page's CSP without scripts.
import { escapeHtml } from "../types";
import { brandText, type Brand } from "../brand";
import { MARK } from "./site-kit";
import { pictureOf } from "../picture";

/** The menu's pages: [key, path, label] */
export const ACCOUNT_PAGES = [
  ["companies", "/dashboard", "Companies"],
  ["billing", "/billing", "Billing"]
] as const;
export const ACCOUNT_PATH = "/account";
/** The approvals inbox (confirmations.ts INBOX_PATH) */
export const APPROVALS_PATH = "/approvals";
export type AccountPage = (typeof ACCOUNT_PAGES)[number][0] | "approvals" | "account";

/** Log out: the menu's form POST, same origin only (worker.ts isCrossSiteWrite); no GET signs out */
export const SIGN_OUT_PATH = "/sign-out";
/** Its form's field then=sign-in: on to the sign-in page (with Google's
 *  account chooser) instead of the landing page: an empty dashboard's
 *  "Use another account" (account-pages.ts) */
export const SIGN_OUT_THEN_SIGN_IN = "sign-in";

/** A person's picture: a circle, the initial when there is no picture. */
export const AVATAR_CSS = `
.av{display:inline-grid;place-items:center;width:22px;height:22px;border-radius:50%;object-fit:cover;flex:none;overflow:hidden;background:rgba(127,127,127,.22);color:inherit;font:600 11px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;text-transform:uppercase}`;

/** A person's picture (only Google's own hosts: pictureOf; no referrer,
 *  lazy), else their initial in a circle; the title says who. */
export function avatar(p: { name?: string | null; email?: string | null; image?: string | null }, size = 22): string {
  const name = String(p.name || "").trim();
  const email = String(p.email || "").trim();
  const who = escapeHtml(name && email ? `${name} <${email}>` : name || email);
  const pic = pictureOf(p.image);
  if (pic) return `<img class="av" src="${escapeHtml(pic)}" alt="${escapeHtml(name || email)}" title="${who}" width="${size}" height="${size}" referrerpolicy="no-referrer" loading="lazy">`;
  const initial = [...(name || email || "?")][0];
  return `<span class="av" title="${who}" role="img" aria-label="${escapeHtml(name || email)}">${escapeHtml(initial)}</span>`;
}

/** The menu's stylesheet: put it in the page's <style> (inline styles only
 *  under the pages' CSP). */
export const ACCOUNT_NAV_CSS = `
.opn{--opn-ink:#14130f;--opn-muted:#6b6a62;--opn-forest:#2f5d46;--opn-rule:rgba(20,19,15,.14);--opn-card:#fffdf8;font:15px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:var(--opn-ink);border-bottom:1px solid var(--opn-rule)}
@media (prefers-color-scheme:dark){.opn{--opn-ink:#ecebe5;--opn-muted:#9a9a92;--opn-forest:#8fc3a5;--opn-rule:rgba(236,235,229,.16);--opn-card:#171a16}}
.opn-in{max-width:820px;margin:0 auto;padding:14px 24px;display:grid;grid-template-columns:auto auto minmax(0,1fr);grid-template-areas:"brand links me";align-items:center;gap:8px 24px}
.opn a{color:inherit;text-decoration:none}
.opn-brand{grid-area:brand;display:flex;align-items:center;gap:9px;font:700 20px Georgia,'Times New Roman',serif;letter-spacing:-.3px;white-space:nowrap}
.opn-brand .mark{width:24px;height:24px;flex:none}
.opn-links{grid-area:links;display:flex;gap:4px;overflow-x:auto;scrollbar-width:none}
.opn-links::-webkit-scrollbar{display:none}
.opn-in a.opn-l{color:var(--opn-muted);padding:6px 10px;border-radius:999px;white-space:nowrap}
.opn-in a.opn-l:hover{color:var(--opn-ink)}
.opn-in a.opn-l[aria-current=page]{color:var(--opn-forest);font-weight:600;background:rgba(127,127,127,.1)}
.opn-n{display:inline-block;min-width:18px;padding:0 5px;border-radius:999px;background:#b42318;color:#fff;font:600 11px/18px -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;text-align:center}
.opn-bell{position:relative;display:inline-grid;place-items:center;width:34px;height:34px;border-radius:50%;color:var(--opn-muted);flex:none}
.opn-bell svg{width:19px;height:19px}
.opn-bell:hover,.opn-bell[aria-current=page]{color:var(--opn-ink);background:rgba(127,127,127,.1)}
.opn-bell:focus-visible{outline:2px solid var(--opn-forest);outline-offset:2px}
.opn-bell .opn-n{position:absolute;top:0;right:-3px;min-width:16px;padding:0 4px;font-size:10px;line-height:16px}
.opn-me{grid-area:me;display:flex;align-items:center;justify-content:flex-end;gap:6px;min-width:0;font-size:13px;color:var(--opn-muted)}
.opn-u{position:relative;min-width:0}
.opn-u summary{list-style:none;display:flex;align-items:center;gap:7px;min-width:0;cursor:pointer;padding:4px 8px;border-radius:999px;font-size:15px;color:var(--opn-ink)}
.opn-u summary::-webkit-details-marker{display:none}
.opn-u summary:hover,.opn-u[open] summary{background:rgba(127,127,127,.1)}
.opn-u summary:focus-visible{outline:2px solid var(--opn-forest);outline-offset:2px}
.opn-u summary span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px}
.opn-u .av{flex:none}
.opn-dd{position:absolute;right:0;top:calc(100% + 6px);z-index:20;display:flex;flex-direction:column;min-width:200px;max-width:min(320px,90vw);padding:6px;background:var(--opn-card);border:1px solid var(--opn-rule);border-radius:12px;box-shadow:0 6px 20px rgba(0,0,0,.12);font-size:14px}
.opn-dd .opn-em{padding:6px 10px;color:var(--opn-muted);font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.opn-me a.opn-l{font-size:15px}
.opn .opn-dd a,.opn .opn-dd button{all:unset;box-sizing:border-box;display:block;width:100%;padding:7px 10px;border-radius:8px;cursor:pointer;color:var(--opn-ink)}
.opn .opn-dd a:hover,.opn .opn-dd button:hover,.opn .opn-dd a:focus-visible,.opn .opn-dd button:focus-visible{background:rgba(127,127,127,.12)}
.opn .opn-dd a[aria-current=page]{color:var(--opn-forest);font-weight:600;background:none}
.opn-dd form{margin:0;display:block}
@media (max-width:760px){
.opn-in{grid-template-columns:auto 1fr;grid-template-areas:"brand me" "links links";padding:12px 18px;gap:6px 10px}
.opn-u summary span{max-width:34vw}
.opn-links{margin:0 -10px}
}
${AVATAR_CSS}`;

const BELL = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>`;

const link = (key: AccountPage, path: string, label: string, current: AccountPage | null | undefined) =>
  `<a class="opn-l" href="${path}"${key === current ? ' aria-current="page"' : ""}>${label}</a>`;

/** The menu. current: the page it is on (none: no link marked). email:
 *  the signed-in founder's, in the menu under their name with Account and
 *  Log out (none: Account alone). me: their name and picture (pages whose
 *  CSP allows Google's images only; none: the email's initial). brand: the host's; null shows
 *  the mark alone (a page that names no brand). approvals: how many wait for
 *  the founder's passkey (confirmations.ts pendingCount), asked of every page
 *  so none forgets it; null: not known (a message page): the link alone. */
export function accountNav(o: { current?: AccountPage | null; email?: string | null; me?: { name?: string | null; image?: string | null } | null; brand: Brand | null; approvals: number | null }): string {
  const n = o.approvals;
  // Approvals: a bell, the number only when some wait
  const bell = `<a class="opn-bell" href="${APPROVALS_PATH}" aria-label="${n == null ? "Approvals" : `Approvals, ${n} waiting`}" title="Approvals"${o.current === "approvals" ? ' aria-current="page"' : ""}>${BELL}${n ? `<span class="opn-n" aria-hidden="true">${n > 99 ? "99+" : n}</span>` : ""}</a>`;
  const links = ACCOUNT_PAGES.map(([key, path, label]) => link(key, path, label, o.current)).join("");
  const name = o.brand ? `<span>${escapeHtml(brandText("Open Polsia", o.brand))}</span>` : "";
  const out = `<form method="post" action="${SIGN_OUT_PATH}"><button type="submit">Log out</button></form>`;
  const account = link("account", ACCOUNT_PATH, "Account", o.current);
  // One item: the picture and name open the email, Account and Log out (no script)
  const who = String(o.me?.name || "").trim() || String(o.email || "");
  const me = `<div class="opn-me">${bell}${
    o.email
      ? `<details class="opn-u"><summary>${avatar({ ...(o.me || {}), email: o.email })}<span>${escapeHtml(who)}</span></summary><div class="opn-dd"><span class="opn-em" title="${escapeHtml(o.email)}">${escapeHtml(o.email)}</span>${account}${out}</div></details>`
      : account
  }</div>`;
  return `<header class="opn"><div class="opn-in"><a class="opn-brand" href="/">${MARK}${name}</a><div class="opn-links" role="navigation" aria-label="Account">${links}</div>${me}</div></header>`;
}
