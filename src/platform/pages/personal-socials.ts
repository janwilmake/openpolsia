// "Personal socials": one icon per network, on /account and on the step
// after an invite (/start/socials). Data: capabilities/social/account-socials.ts.
// Grey with a plus: a button that starts the connection; in its colour with
// a tick: connected, and on /account it opens what there is (the name,
// what was posted per company, Disconnect); "Reconnect" on it when the
// network wants a new sign-in; "coming soon" under one that waits for the
// network's approval: no button. Plain forms and the browser's own popover: no
// script. networkIcon is every signed-in page's.
import type { PersonalAccount, PersonalSocials } from "../../capabilities/social/account-socials";
import { DEFAULT_LANG, fill, stringsOf, type Lang } from "../strings";
import { escapeHtml } from "../types";
import { xSharePriceLine } from "../../capabilities/social/x-price";
import { SIMPLE_ICONS } from "./brand-icons";

const iconOf = (network: string) => {
  const id = network === "linkedin_page" ? "linkedin" : network;
  return Object.prototype.hasOwnProperty.call(SIMPLE_ICONS, id) ? SIMPLE_ICONS[id] : null;
};

/** A network's logo, one colour (the text's): brand-icons.ts */
export function networkIcon(network: string): string {
  const si = iconOf(network);
  return si ? `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${si.path}"/></svg>` : "";
}

/** Its brand colour; a black logo takes the text's (readable in the dark too) */
const colour = (network: string) => {
  const hex = iconOf(network)?.hex;
  return hex && hex !== "#000000" ? ` style="--c:${hex}"` : "";
};

const POST = `<form method="post" action="/api/account/socials"`;
const https = (u: string | null): u is string => !!u && /^https:\/\/[^\s"'<>]+$/.test(u);
const mark = (d: string) => `<span class="mk"><svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg></span>`;
const PLUS = mark("M6 2.5v7M2.5 6h7");
const TICK = mark("M2.5 6.5 5 9l4.5-5.5");

/** In which companies' inboxes its comments and messages are: a button each */
function shares(a: PersonalAccount, network: string): string {
  if (!a.shares?.length) return "";
  const to = (company: string, on: boolean, text: string, name: string) =>
    `${POST}><input type="hidden" name="key" value="${escapeHtml(a.key)}"><input type="hidden" name="company" value="${escapeHtml(company)}"><button name="share" value="${on ? "on" : "off"}" aria-label="${escapeHtml(name)}">${text}</button></form>`;
  return `<p class="hint">Its comments and messages in the inbox of these companies. Everyone in a company, and their AIs, can read what you share. An answer goes out only on your own yes, as an admin or the owner there.${network === "x" ? ` ${xSharePriceLine()}` : ""}</p><ul class="sh">${a.shares
    .map((s) => `<li><span>${escapeHtml(s.company)}</span><small>${s.on ? "Shared" : "Not shared"}</small>${s.on ? to(s.id, false, "Stop", `Stop sharing with ${s.company}`) : to(s.id, true, "Share", `Share with ${s.company}`)}</li>`)
    .join("")}</ul>${a.shares.length > 1 && a.shares.some((s) => !s.on) ? to("all", true, "Share with all my companies", "Share with all my companies") : ""}`;
}

/** One account behind its icon: who, what was posted from it, the way out */
function account({ network, label, connectable, soon }: PersonalSocials[number], a: PersonalAccount): string {
  const who = escapeHtml(a.who || label);
  const posted = a.posted
    .map(
      (c) =>
        `<li><b>${escapeHtml(c.company)}</b>${c.posts
          .map((p) => {
            const by = p.asked && p.approved && p.asked !== p.approved ? `${p.asked}, approved by ${p.approved}` : p.approved || p.asked || "";
            const words = escapeHtml(p.words || "Post");
            return `<span class="po">${https(p.url) ? `<a href="${escapeHtml(p.url)}" target="_blank" rel="noopener">${words}</a>` : words}</span><small>${escapeHtml(p.on)}${by ? `, ${escapeHtml(by)}` : ""}</small>`;
          })
          .join("")}</li>`
    )
    .join("");
  const again = a.again && connectable ? `${POST}><button class="cta" name="network" value="${escapeHtml(network)}">Reconnect</button></form>` : "";
  return `<div class="pa"><strong>${https(a.url) ? `<a href="${escapeHtml(a.url)}" target="_blank" rel="noopener">${who}</a>` : who}</strong>
${a.again && !connectable ? `<p class="hint">${soon ? `It can't be connected again until ${escapeHtml(label)} approves our app.` : "It can't be connected again through Claude for now. Another AI app can (not ChatGPT)."}</p>` : ""}${posted ? `<ul>${posted}</ul>` : `<p class="hint">No posts yet.</p>`}${shares(a, network)}
<div class="btns">${again}${POST} onsubmit="return confirm('Disconnect it everywhere? Posts scheduled from it are cancelled.')"><button name="key" value="${escapeHtml(a.key)}">Disconnect</button></form></div></div>`;
}

/** The icons. start: on the step after an invite, where Connect comes back
 *  to that page and a connected one only shows that it is */
export function socialIcons(socials: PersonalSocials, o: { lang?: Lang; start?: boolean } = {}): string {
  const s = stringsOf(o.lang ?? DEFAULT_LANG).socials;
  const items = socials.map((n) => {
    const label = escapeHtml(n.label);
    const icon = networkIcon(n.network);
    if (n.soon && !n.accounts.length) return `<li class="soon"><span class="si" role="img" aria-label="${label}: ${escapeHtml(s.soon)}" title="${label}">${icon}</span><small aria-hidden="true">${escapeHtml(s.soon)}</small></li>`;
    if (!n.accounts.length) {
      const name = escapeHtml(fill(s.connect, { network: n.label }));
      return `<li>${POST}>${o.start ? `<input type="hidden" name="from" value="start">` : ""}<button class="si" name="network" value="${escapeHtml(n.network)}" aria-label="${name}" title="${name}"${colour(n.network)}>${icon}${PLUS}</button></form></li>`;
    }
    const again = n.accounts.some((a) => a.again);
    const who = n.accounts.map((a) => a.who || n.label).join(", ");
    const name = escapeHtml(again ? `${n.label}: ${who}, reconnect` : fill(s.connected, { network: n.label, who }));
    if (o.start) return `<li><span class="si on" role="img" aria-label="${name}" title="${name}"${colour(n.network)}>${icon}${TICK}</span></li>`;
    const id = `soc-${escapeHtml(n.network)}`;
    return `<li><button type="button" class="si on${again ? " again" : ""}" popovertarget="${id}" aria-label="${name}" title="${name}"${colour(n.network)}>${icon}${again ? `<span>Reconnect</span>` : TICK}</button>
<div popover class="sop" id="${id}" role="dialog" aria-label="${label}"><div class="soh"><h2>${label}</h2><button type="button" popovertarget="${id}" popovertargetaction="hide">Close</button></div>${n.accounts.map((a) => account(n, a)).join("")}${n.connectable ? `${POST} class="add"><button name="network" value="${escapeHtml(n.network)}">Add another</button></form>` : ""}</div></li>`;
  });
  return `<ul class="sis">${items.join("")}</ul>`;
}

/** /account's section, next to Connected agents */
export const personalSocialsHTML = (socials: PersonalSocials): string =>
  socials.some((n) => n.connectable || n.accounts.length) ? `<section class="card" id="socials" aria-labelledby="socials-h"><h2 id="socials-h">Personal socials</h2>${socialIcons(socials)}</section>` : "";

export const SOCIAL_ICONS_CSS = `
/* Six fit on one row of a phone's dashboard card (305px at 375, 290 at 360) */
.sis{list-style:none;display:flex;flex-wrap:wrap;gap:10px 8px;padding:0}
@media (max-width:374px){.sis{column-gap:5px}}
.sis li{margin:0}
/* Its words are never wider than the icon (44px), in any language */
.sis .soon{display:grid;justify-items:center;gap:4px;width:44px}
.sis .soon small{font-size:6.5px;line-height:1.2;letter-spacing:0;white-space:nowrap;color:var(--muted)}
.si{--k:var(--c,var(--ink));position:relative;display:inline-flex;align-items:center;justify-content:center;gap:8px;min-width:44px;height:44px;padding:0 10px;border:1px solid var(--rule);border-radius:12px;background:transparent;color:var(--muted);font:600 13px var(--sans)}
button.si{cursor:pointer}
.si>svg{width:22px;height:22px;flex:none}
.si>span{color:var(--ink)}
.si .mk{position:absolute;right:-5px;bottom:-5px;display:grid;place-items:center;width:18px;height:18px;border-radius:50%;background:var(--card);border:1px solid var(--rule);color:var(--muted)}
.si .mk svg{width:10px;height:10px}
.si.on,.si:active,.si:focus-visible{color:var(--k)}
.si.on .mk{background:var(--forest);border-color:var(--forest);color:var(--paper)}
.si.again{border-color:var(--amber)}
.si:focus-visible{outline:2px solid var(--forest);outline-offset:2px}
@media (hover:hover){.si:hover{color:var(--k)}}
/* Coming soon: never in its colour */
.soon .si{--k:var(--muted)}
.soon .si svg{opacity:.6}
@media (prefers-color-scheme:dark){.si{--k:color-mix(in srgb,var(--c,var(--ink)) 72%,#fff)}}
`;
/** A window over the page (the browser's popover, no script): also
 *  /billing's limits (payments/pages/billing.ts) */
export const POPUP_CSS = `
.sop{margin:auto;width:min(400px,calc(100vw - 32px));max-height:min(560px,calc(100vh - 48px));overflow:auto;background:var(--card);color:var(--ink);border:1px solid var(--rule);border-radius:14px;padding:14px 18px 18px;box-shadow:0 12px 40px rgba(0,0,0,.22)}
.sop::backdrop{background:rgba(0,0,0,.28)}
.soh{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:8px}
.card .soh h2{margin:0}`;
export const PERSONAL_SOCIALS_CSS = `${SOCIAL_ICONS_CSS}${POPUP_CSS}
#socials{padding-bottom:18px}
#socials-h{margin-bottom:10px}
.pa{padding:12px 0;border-top:1px solid var(--rule);overflow-wrap:anywhere}
.pa ul{list-style:none;margin:8px 0 12px;font-size:14px}
.pa li+li{margin-top:8px}
.pa .po{display:block;margin-top:5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pa small{display:block;font-size:12px;color:var(--muted)}
.pa .hint{margin:4px 0 12px}
.pa .sh li{display:flex;align-items:center;gap:8px;margin-top:6px}
.pa .sh li span{flex:1;min-width:0}
.pa .cta{padding:5px 14px;font-size:13px;border-color:var(--ink)}
.sop .add{padding-top:12px;border-top:1px solid var(--rule)}
`;
