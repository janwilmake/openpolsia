// The menu at the top of every signed-in page: the brand (to /, the landing),
// Companies, Billing, Agents, Approvals (with how many wait, 0 too), and at the right the founder's email with
// their picture (on the pages that pass it: avatar) and Log out (a form
// POST to /sign-out, same origin only: worker.ts
// isCrossSiteWrite) and Account (export, delete: pages/account-pages.ts). One line on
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
  ["billing", "/billing", "Billing"],
  ["agents", "/mcp", "Agents"]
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
.opn{--opn-ink:#14130f;--opn-muted:#6b6a62;--opn-forest:#2f5d46;--opn-rule:rgba(20,19,15,.14);font:15px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:var(--opn-ink);border-bottom:1px solid var(--opn-rule)}
@media (prefers-color-scheme:dark){.opn{--opn-ink:#ecebe5;--opn-muted:#9a9a92;--opn-forest:#8fc3a5;--opn-rule:rgba(236,235,229,.16)}}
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
.opn-n.none{background:rgba(127,127,127,.18);color:inherit}
.opn-me{grid-area:me;display:flex;align-items:center;justify-content:flex-end;gap:6px;min-width:0;font-size:13px;color:var(--opn-muted)}
.opn-me span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px}
.opn-me a.opn-l{font-size:15px}
.opn-me form{margin:0;display:inline}
.opn-me button{all:unset;cursor:pointer;color:var(--opn-muted);text-decoration:underline;text-underline-offset:2px;white-space:nowrap;font-size:13px}
.opn-me button:hover{color:var(--opn-ink)}
.opn-me .av{flex:none;max-width:none;margin-right:2px}
@media (max-width:760px){
.opn-in{grid-template-columns:auto 1fr;grid-template-areas:"brand me" "links links";padding:12px 18px;gap:6px 10px}
.opn-me span{max-width:34vw}
.opn-links{margin:0 -10px}
}
${AVATAR_CSS}`;

const link = (key: AccountPage, path: string, label: string, current: AccountPage | null | undefined) =>
  `<a class="opn-l" href="${path}"${key === current ? ' aria-current="page"' : ""}>${label}</a>`;

/** The menu. current: the page it is on (none: no link marked). email:
 *  the signed-in founder's, with Log out (none: neither shown). me: their
 *  name and picture, shown before the email (pages whose CSP allows
 *  Google's images only; none: no picture). brand: the host's; null shows
 *  the mark alone (a page that names no brand). approvals: how many wait for
 *  the founder's passkey (confirmations.ts pendingCount), asked of every page
 *  so none forgets it; null: not known (a message page): the link alone. */
export function accountNav(o: { current?: AccountPage | null; email?: string | null; me?: { name?: string | null; image?: string | null } | null; brand: Brand | null; approvals: number | null }): string {
  const n = o.approvals;
  const waiting = n == null ? "" : ` <span class="opn-n${n > 0 ? "" : " none"}" aria-label="${n} waiting">${n > 99 ? "99+" : n}</span>`;
  const approvals = link("approvals", APPROVALS_PATH, `Approvals${waiting}`, o.current);
  const links = ACCOUNT_PAGES.map(([key, path, label]) => link(key, path, label, o.current)).join("") + approvals;
  const name = o.brand ? `<span>${escapeHtml(brandText("Open Polsia", o.brand))}</span>` : "";
  const out = `<form method="post" action="${SIGN_OUT_PATH}"><button type="submit">Log out</button></form>`;
  const me = `<div class="opn-me">${o.email ? `${o.me ? avatar({ ...o.me, email: o.email }) : ""}<span title="${escapeHtml(o.email)}">${escapeHtml(o.email)}</span>${out}` : ""}${link("account", ACCOUNT_PATH, "Account", o.current)}</div>`;
  return `<header class="opn"><div class="opn-in"><a class="opn-brand" href="/">${MARK}${name}</a><div class="opn-links" role="navigation" aria-label="Account">${links}</div>${me}</div></header>`;
}
