// The pages of an invite by a link (invite-link.ts), in the start flow's
// look: what someone's friend sees first, often on a phone, without knowing
// us. Its preview card (WhatsApp, iMessage, mail) says who and which
// company, nothing else. And the page to share it from.
import { composeLink } from "../../mcp/tools/share";
import { fill, langTag, stringsOf } from "../strings";
import { copyBox, copyScript, shell, type StartView } from "./start-pages";
import { esc } from "./site-kit";

/** Safe to show: who invites (null: their name isn't known) and the company */
export interface InviteNames {
  by: string | null;
  company: string;
}

const CSS = `
h1{font-size:clamp(28px,5.4vw,40px)}
.points{padding-left:20px;margin-bottom:22px}
.quote{margin:0 0 20px;padding:2px 0 2px 14px;border-left:3px solid var(--forest);font-size:18px;overflow-wrap:anywhere}
.share{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:0 0 14px}
.share .btn{min-height:50px;padding:10px;font-size:16px;margin:0}
.share .all{grid-column:1/-1}
.copy.say code{font-size:16px}
`;

const vars = (v: StartView, n: InviteNames) => ({ by: n.by ?? "", company: n.company, brand: v.brand.name });
const titleOf = (v: StartView, n: InviteNames) => fill(n.by ? stringsOf(v.lang).invite.title : stringsOf(v.lang).invite.titleNoName, vars(v, n));

/** The preview card: the same on both pages, so sharing either shows it */
const card = (v: StartView, n: InviteNames) =>
  [
    ["og:type", "website"],
    ["og:site_name", v.brand.name],
    ["og:title", titleOf(v, n)],
    ["og:description", fill(stringsOf(v.lang).invite.what, vars(v, n))],
    ["og:image", `https://${v.brand.siteDomain}/logo-1024.png`]
  ]
    .map(([k, x]) => `\n<meta property="${k}" content="${esc(x)}">`)
    .join("") + `\n<meta name="twitter:card" content="summary">`;

/** The link's own page, with the button that joins. signedInAs: null, it
 *  goes by the sign-in first (then the inviter's address comes masked);
 *  what they agree to is all here, they may not see it again. */
export function inviteJoinHTML(v: StartView, o: InviteNames & { inviter: string; why: string | null; signedInAs: string | null }): string {
  const s = stringsOf(v.lang);
  const w = s.invite;
  const x = vars(v, o);
  const title = titleOf(v, o);
  const next = `/sign-in?next=${encodeURIComponent(v.path)}`;
  return shell(
    v,
    title,
    `<h1>${esc(title)}</h1>
<p class="who">${esc(o.inviter)}</p>${o.why ? `<p class="quote">${esc(o.why)}</p>` : ""}<p>${esc(fill(w.what, x))}</p>
<ul class="points"><li>${esc(w.sees)}</li><li>${esc(fill(w.socials, x))}</li><li>${esc(w.free)}</li></ul>
<form method="post" action="${esc(v.path)}"><button class="btn full" type="submit">${esc(fill(w.join, x))}</button></form>${
      o.signedInAs ? `
<p class="foot"><span>${esc(fill(s.signIn.signedInAs, { email: o.signedInAs }))}</span><a href="${esc(next)}&amp;switch=1">${esc(w.other)}</a></p>` : ""
    }`,
    { css: CSS, head: card(v, o) }
  );
}

/** Where to share the link: the phone's own share sheet where there is one
 *  (the script shows it), then the ways that work everywhere */
export function inviteShareHTML(v: StartView, o: InviteNames & { url: string; until: number; /** For a few: how many can still join */ few: number | null }): string {
  const s = stringsOf(v.lang);
  const w = s.invite;
  const x = vars(v, o);
  const few = o.few !== null;
  const text = fill(few ? w.messageFew : w.message, x);
  const title = fill(few ? w.shareTitleFew : w.shareTitle, x);
  const until = new Date(o.until).toLocaleDateString(langTag(v.lang), { day: "numeric", month: "long", timeZone: "UTC" });
  const way = (channel: string, label: string, tab = false) => `<a class="btn plain" href="${esc(composeLink(channel, o.url, text, titleOf(v, o))!)}"${tab ? ' target="_blank" rel="noopener noreferrer"' : ""}>${esc(label)}</a>`;
  return shell(
    { ...v, path: `${v.path}/share` },
    title,
    `<h1>${esc(title)}</h1><p class="who">${esc(fill(o.few === 0 ? w.shareLineFull : few && o.few !== 1 ? w.shareLineFew : w.shareLine, { date: until, n: String(o.few) }))}</p>
${copyBox(s, `${text}\n\n${o.url}`, { say: true })}
<div class="share"><button class="btn all" type="button" id="share" hidden>${esc(w.share)}</button>${way("whatsapp", "WhatsApp", true)}${way("sms", w.text)}${way("email", s.signIn.emailLabel)}</div>
<p class="foot"><a href="${esc(v.path)}">${esc(w.mine)}</a></p>`,
    { css: CSS, head: card(v, o), script: copyScript(s) + SHARE_SCRIPT(text, o.url, v.path) }
  );
}

const js = (v: string) => JSON.stringify(v).replace(/</g, "\\u003c");
/** The share sheet; and the address bar has the link itself, so the
 *  browser's own Share sends the invite, not this page */
const SHARE_SCRIPT = (text: string, url: string, path: string) => `
(function () {
  var b = document.getElementById("share");
  if (navigator.share) {
    b.hidden = false;
    b.addEventListener("click", function () { navigator.share({ text: ${js(text)}, url: ${js(url)} }).catch(function () {}); });
  }
  history.replaceState(null, "", ${js(path)});
})();
`;

/** A link that doesn't work (any reason: the same words) */
export function inviteClosedHTML(v: StartView): string {
  const w = stringsOf(v.lang).invite;
  return shell(v, w.closedTitle, `<h1>${esc(w.closedTitle)}</h1><p>${esc(w.closed)}</p>`, { css: CSS, still: true });
}

/** They left again (a wrong account at the sign-in) */
export function inviteLeftHTML(v: StartView, company: string, /** Their link still lets another account in */ open: boolean): string {
  const w = stringsOf(v.lang).invite;
  const title = fill(w.left, { company });
  return shell(v, title, `<h1>${esc(title)}</h1><p>${esc(open ? w.leftNextOpen : w.leftNext)}</p>`, { css: CSS, still: true });
}

/** To the signed-in friend: why they can't join by this link now */
export function inviteSayHTML(v: StartView, what: "blocked" | "full" | "wait", o: InviteNames): string {
  const w = stringsOf(v.lang).invite;
  const x = vars(v, o);
  // (out again after joining as the wrong account: on with the right one)
  const other = what === "blocked" ? `<p class="foot"><a href="/sign-in?next=${encodeURIComponent(v.path)}&amp;switch=1">${esc(w.other)}</a></p>` : "";
  return shell(v, fill(w.notNow, x), `<h1>${esc(fill(w.notNow, x))}</h1><p>${esc(fill(w[what], x))}</p>${other}`, { css: CSS, still: true });
}
