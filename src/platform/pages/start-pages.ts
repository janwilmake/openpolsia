// The pages of the start flow (start-flow.ts): one question or one task a
// page, in the landing page's colours, light and dark. They
// are forms and links, and work without script up to the install step; the
// one small script copies, notes the install click and waits for the
// connection. Every text is in strings/; brand names come from the brand
// (no brandText here: a page can show the visitor's own line).
import { brandText, inConfig, type Brand } from "../brand";
import { ONBOARDING_TEXT_MAX } from "../onboarding";
import { AGREED_FIELD, GOOGLE_G, MICROSOFT_LOGO } from "../../mcp/pages/mcp-consent";
import { DEFAULT_LANG, LANG_MENU_CSS, agreeHTML, fill, langHref, langMenu, langTag, rich, stringsOf, type Lang, type Strings } from "../strings";
import { PLAN_STEPS, type StartOffer, type StartPlan } from "../start-hooks";
import { CLAUDE_CONNECTORS_URL, CLIENTS, type ClientGuide } from "./clients";
import { IN_BROWSER, LOGOS_CSS, MARK, claudeAddUrl, esc, icon, logo } from "./site-kit";

export interface StartView {
  brand: Brand;
  lang: Lang;
  /** The page's inline script runs with it (CSP) */
  nonce: string;
  phone: boolean;
  android?: boolean;
  /** In the US (Gemini takes a server of your own only there) */
  us?: boolean;
  /** Opened inside an app (X, Instagram, Facebook, LinkedIn, TikTok,
   *  Threads, Snapchat or another: start-flow.ts inAppOf) */
  inApp?: boolean;
  /** This page's address: the language menu's links */
  path: string;
  /** HTML under the button that gives the answer ("" without a draft site) */
  agree: string;
  /** Who builds it: two buttons, or none: the page's own */
  offer?: StartOffer | null;
  /** The offer went while they were choosing */
  gone?: string;
  /** The company they just joined by an invite */
  joined?: string | null;
}

/** The company of an answer given by someone who already had one. made: new
 *  for it; else the one of theirs they named under "Grow my company" */
export interface StartCompany {
  id: string;
  name: string;
  slug: string;
  made: boolean;
  /** join: someone else's, by an invite */
  how: "idea" | "surprise" | "grow" | "join";
  /** join: the first message the inviter left */
  task?: string | null;
  /** join: who wrote it */
  by?: string | null;
}

/** First, on every device: a good phone app with many users that takes a
 *  server of your own. Gemini's does only in the US. The rest is under Other. */
const big = (v: StartView): string[] => ["claude", ...(v.us ? ["gemini-app"] : []), "grok"];
/** Can this visitor add it here? */
const worksHere = (v: StartView, c: ClientGuide): boolean => !v.phone || c.phone === true || (c.phone === "iphone" && !v.android);

/** The connector's address; ref=start: this flow (mcp_grant.ref) */
export const startMcpUrl = (brand: Brand) => `https://${brand.siteDomain}/mcp?ref=start`;
/** Without the ending for iPhones on an Android phone (an iPad says it is a Mac) */
export const startClaudeUrl = (brand: Brand, android = false) => brandText(claudeAddUrl("start"), brand).replace(android ? IN_BROWSER : "", "");
export const startCursorUrl = (brand: Brand) =>
  `cursor://anysphere.cursor-deeplink/mcp/install?name=${encodeURIComponent(brand.name)}&config=${encodeURIComponent(btoa(JSON.stringify({ url: startMcpUrl(brand) })))}`;

const STYLE = `
:root{--paper:#f7f5ef;--ink:#14130f;--muted:#6b6a62;--forest:#2f5d46;--rule:rgba(20,19,15,.16);--card:#fffdf8;--leaf:rgba(47,93,70,.07);--sans:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;--serif:Georgia,'Times New Roman',serif}
@media (prefers-color-scheme:dark){:root{--paper:#10120f;--ink:#ecebe5;--muted:#9a9a92;--forest:#8fc3a5;--rule:rgba(236,235,229,.18);--card:#171a16;--leaf:rgba(143,195,165,.09)}}
*{box-sizing:border-box;margin:0}
html,body{background:var(--paper);color:var(--ink)}
body{font:16px/1.5 var(--sans);-webkit-font-smoothing:antialiased;min-height:100vh;min-height:100dvh;display:flex;flex-direction:column}
a{color:inherit;text-underline-offset:3px}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:24px 28px 0}
.brand{display:inline-flex;align-items:center;gap:10px;font:700 21px var(--serif);letter-spacing:-.3px;text-decoration:none}
.brand .mark{width:26px;height:26px;flex:none}
main{flex:1;width:100%;max-width:560px;margin:0 auto;padding:clamp(32px,9vh,96px) 20px 40px;position:relative;z-index:1}
main.wide{max-width:860px}
h1{font:700 clamp(32px,6vw,46px)/1.12 var(--serif);letter-spacing:-1px;margin-bottom:28px;text-wrap:balance;overflow-wrap:break-word}
.opts{display:grid;gap:12px;list-style:none;padding:0}
.opt{display:flex;align-items:center;gap:14px;width:100%;min-height:72px;padding:14px 20px;border:1px solid var(--rule);border-radius:16px;background:var(--card);color:inherit;font:600 19px/1.25 var(--sans);text-align:left;text-decoration:none;cursor:pointer;transition:border-color .15s,background-color .15s}
.opt:disabled{background:none;color:var(--muted);opacity:1;cursor:default}
.opt:disabled .tile{filter:grayscale(1);opacity:.55;box-shadow:none}
.opt:not(:disabled):hover{border-color:var(--forest);background:var(--leaf)}
.opt>.ico{width:20px;height:20px;margin-left:auto;flex:none;color:var(--muted)}
.opt small{display:block;font-size:14px;font-weight:400;color:var(--muted);margin-top:2px}
.opt .tile{width:42px;height:42px;border-radius:11px;flex:none}
.opt .tile .logo{width:23px;height:23px}
.few{grid-template-columns:repeat(auto-fill,minmax(min(100%,165px),1fr))}
.few .opt{min-height:58px;padding:8px 12px;font-size:15px;gap:10px}
.few .opt .tile{width:34px;height:34px;border-radius:9px}
.few .opt .tile .logo{width:18px;height:18px}
.few .opt small{font-size:13px;margin:0}
.few+.note{margin-top:16px}
label{display:block;color:var(--muted);font-size:15px;margin-bottom:8px}
.line{width:100%;height:56px;padding:0 18px;border:1px solid var(--rule);border-radius:14px;background:var(--card);color:inherit;font:18px var(--sans)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:10px;min-height:54px;padding:12px 28px;border:0;border-radius:999px;background:var(--ink);color:var(--paper);font:600 18px var(--sans);text-decoration:none;cursor:pointer}
.btn:hover{opacity:.9}
.btn.full{width:100%;margin-top:14px}
.btn.plain{background:transparent;color:inherit;border:1px solid var(--rule);font-size:17px}
.btn.plain:hover{border-color:var(--muted)}
.or{display:flex;align-items:center;gap:12px;color:var(--muted);font-size:14px;margin:16px 0 2px}
.or::before,.or::after{content:"";flex:1;height:1px;background:var(--rule)}
.err{color:#a3261c;font-size:15px;margin-top:8px}
@media (prefers-color-scheme:dark){.err{color:#ff9d92}}
.btn.less{min-height:46px;font-size:16px}
.offer{margin:10px 4px 4px;font-size:15px;color:var(--muted)}
.idp{display:grid;gap:12px}
.idp button{position:relative;display:flex;align-items:center;justify-content:center;width:100%;min-height:56px;padding:0 52px;border-radius:999px;background:#fff;font:600 17px var(--sans);cursor:pointer}
.idp button:hover{background:#f6f7f8}
.idp button svg{position:absolute;left:20px;top:50%;width:22px;height:22px;transform:translateY(-50%)}
.idp .google{border:1px solid #747775;color:#1f1f1f}
.idp .microsoft{border:1px solid #8c8c8c;color:#5e5e5e}
.mail .line{margin-top:14px}
.who{color:var(--muted);margin:-14px 0 20px;overflow-wrap:anywhere}
.in{display:flex;align-items:center;gap:8px;color:var(--forest);font-weight:600;margin-bottom:10px;overflow-wrap:anywhere}
.in .ico{width:20px;height:20px;flex:none}
.agree{color:var(--muted);font-size:13px;margin-top:14px}
p,ol{margin-bottom:16px}
ol{padding-left:22px}
li{margin-bottom:8px}
.opts li{margin:0}
.note{color:var(--muted);font-size:14.5px}
.copy{display:flex;align-items:flex-start;gap:10px;border:1px solid var(--rule);border-radius:12px;background:var(--card);padding:8px 8px 8px 14px;margin:8px 0 16px}
.copy code{flex:1;min-width:0;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;padding:6px 0}
.copy.say code{font:17px/1.45 var(--sans)}
.copy.one code{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.copy button{flex:none;min-height:36px;padding:0 14px;border:1px solid var(--rule);border-radius:999px;background:transparent;color:inherit;font:600 14px var(--sans);cursor:pointer}
.copy button:hover{border-color:var(--muted)}
.as-link{border:0;background:none;padding:0;font:inherit;color:var(--forest);text-decoration:underline;cursor:pointer}
details{margin-bottom:16px}
summary{cursor:pointer;color:var(--muted);font-size:14.5px}
.wait{display:flex;align-items:center;gap:10px;border-top:1px solid var(--rule);margin-top:24px;padding-top:18px;font-weight:600}
.wait i{width:11px;height:11px;border-radius:50%;background:var(--forest);flex:none;animation:p 1.4s ease-in-out infinite}
.wait.off i,.wait.on i{animation:none}
.wait.off i{opacity:.35}
.wait a{font-weight:400;font-size:15px}
@keyframes p{50%{opacity:.25;transform:scale(.75)}}
.allow{border:1px solid var(--rule);border-radius:16px;background:var(--card);padding:18px 20px;margin-bottom:24px}
.allow h2{font:700 18px/1.3 var(--sans);margin-bottom:12px}
.allow .btn{padding-inline:18px;text-align:center}
.allow p:last-child{margin-bottom:0}
.plan h2{font:700 22px/1.25 var(--serif);margin-bottom:12px}
.plan ol{padding-left:20px}
.plan li{margin-bottom:14px;font-weight:600}
.plan .copy{font-weight:400;margin:6px 0 0}
.plan .copy.say code{font-size:15px}
@media (min-width:960px){main.both{max-width:1120px}.both .pair{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr);gap:32px;align-items:start}}
.foot{display:flex;flex-wrap:wrap;gap:8px 20px;margin-top:18px;font-size:15px;color:var(--muted)}
.foot a{color:var(--muted)}
.ok{display:inline-grid;place-items:center;width:52px;height:52px;border-radius:50%;background:var(--forest);color:var(--paper);margin-bottom:16px}
.ok .ico{width:28px;height:28px}
[hidden]{display:none!important}
:is(a,button,input,summary):focus-visible{outline:3px solid var(--forest);outline-offset:2px}
@media (max-width:480px){header{padding:20px 20px 0}.btn{width:100%}}
@media (prefers-reduced-motion:reduce){.wait i{animation:none}}
`;

/** Also the pages of /oauth/authorize (connect-pages.ts; css and cls: theirs) */
export function shell(v: StartView, title: string, body: string, o: { script?: string; wide?: boolean; both?: boolean; /** No language menu: the page isn't at an address of its own */ still?: boolean; css?: string; cls?: string } = {}): string {
  return `<!doctype html>
<html lang="${langTag(v.lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><meta name="color-scheme" content="light dark"><title>${esc(title)} · ${esc(v.brand.name)}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>${LOGOS_CSS}${STYLE}${LANG_MENU_CSS}${o.css ?? ""}</style></head><body${o.cls ? ` class="${o.cls}"` : ""}>
<header><a class="brand" href="/">${MARK}<span>${esc(v.brand.name)}</span></a>${o.still ? "" : langMenu(v.lang, (l) => langHref(v.path, l))}</header>
<main${o.wide ? ` class="wide${o.both ? " both" : ""}"` : ""}>
${body}
</main>
${o.script ? `<script nonce="${v.nonce}">${o.script}</script>` : ""}
</body></html>`;
}

const back = (s: Strings, href: string) => `<p class="foot"><a href="${href}">${esc(s.start.back)}</a></p>`;

/** /start: a new company, or grow mine */
export function choosePageHTML(v: StartView): string {
  const s = stringsOf(v.lang);
  const opt = (href: string, label: string) => `<li><a class="opt" href="${href}">${esc(label)}${icon("arrow")}</a></li>`;
  return shell(v, s.start.choose, `<h1>${esc(s.start.choose)}</h1><ul class="opts">${opt("/start/new", s.start.chooseNew)}${opt("/start/grow", s.start.chooseGrow)}</ul>`);
}

export type AnswerError = "empty" | "long" | "many";
export const line = (hint: string, text: string, error: string) =>
  `<label for="line">${esc(hint)}</label><input class="line" id="line" name="onboarding_text" maxlength="${ONBOARDING_TEXT_MAX}" autocomplete="off" autofocus value="${esc(text)}"${error ? ' aria-invalid="true" aria-describedby="err"' : ""}>${
    error ? `<p class="err" id="err" role="alert">${esc(error)}</p>` : ""
  }`;
/** Who builds it: each button is the choice. The first, unseen button is off,
 *  so Enter in the line chooses nothing. No offer: the page's own button. */
const buttons = (v: StartView, own: string) =>
  v.offer
    ? `<button disabled hidden></button>
<button class="btn full" name="build" value="1">${esc(v.offer.yes)}</button><p class="offer">${esc(v.offer.note)}</p>
<button class="btn plain less full" name="build" value="0">${esc(v.offer.no)}</button>`
    : `${v.gone ? `<p class="offer" role="status">${esc(v.gone)}</p>` : ""}${own}`;
const errorText = (s: Strings, e?: AnswerError) => (e ? s.start[e] : "");

/** /start/new: the idea in one line, or "Surprise me" */
export function newPageHTML(v: StartView, text: string, error?: AnswerError): string {
  const s = stringsOf(v.lang);
  return shell(
    v,
    s.start.idea,
    `<h1>${esc(s.start.idea)}</h1>
<form method="post" action="/start/new">${line(s.start.ideaHint, text, errorText(s, error))}
${buttons(v, `<button class="btn full" name="onboarding" value="idea">${esc(s.start.build)}</button>`)}
<div class="or">${esc(s.start.or)}</div>
<button class="btn plain${v.offer ? " less" : ""} full" name="onboarding" value="surprise">${esc(s.start.surprise)}</button>${v.agree ? `<p class="agree">${v.agree}</p>` : ""}</form>
${back(s, "/start")}`
  );
}

/** /start/grow: the company they already have, in one line */
export function growPageHTML(v: StartView, text: string, error?: AnswerError): string {
  const s = stringsOf(v.lang);
  return shell(
    v,
    s.start.grow,
    `<h1>${esc(s.start.grow)}</h1>
<form method="post" action="/start/grow">${line(s.start.growHint, text, errorText(s, error))}
${buttons(v, `<button class="btn full" name="onboarding" value="existing">${esc(s.start.next)}</button>`)}${v.agree ? `<p class="agree">${v.agree}</p>` : ""}</form>
${back(s, "/start")}`
  );
}

/** The sign-in page as a step (sign-in.ts): the same texts and fields as the
 *  one for everyone (signInPageHTML), in this flow's look. No script: it has
 *  the sign-in pages' headers. */
export function signInStepHTML(v: Pick<StartView, "brand" | "lang" | "path">, o: { next: string; action: string; microsoft: boolean; error?: string; email?: string; signedInAs?: string; back?: string; note?: string }): string {
  const s = stringsOf(v.lang).signIn;
  const next = `<input type="hidden" name="next" value="${esc(o.next)}">`;
  return shell(
    { nonce: "", phone: false, agree: "", ...v },
    s.title,
    `<h1>${esc(s.title)}</h1>${o.signedInAs ? `<p class="who">${esc(fill(s.signedInAs, { email: o.signedInAs }))}</p>` : ""}
<form method="post" action="${esc(o.action)}">${next}${AGREED_FIELD}<div class="idp"><button type="submit" class="google" name="via" value="google">${GOOGLE_G}<span>${esc(s.google)}</span></button>${
      o.microsoft ? `<button type="submit" class="microsoft" name="via" value="microsoft">${MICROSOFT_LOGO}<span>${esc(s.microsoft)}</span></button>` : ""
    }</div></form>
<div class="or">${esc(s.or)}</div>
<form method="post" action="${esc(o.action)}" class="mail">${next}<input class="line" type="email" name="email" required maxlength="254" autocomplete="email" placeholder="you@example.com" aria-label="${esc(s.emailLabel)}" value="${esc(o.email ?? "")}"${o.error ? ' aria-invalid="true" aria-describedby="err"' : ""}>${
      o.error ? `<p class="err" id="err" role="alert">${esc(o.error)}</p>` : ""
    }
<button class="btn plain full" type="submit" name="via" value="email">${esc(s.send)}</button></form>
<p class="agree">${agreeHTML(v.lang, s.agree)}</p>${o.note ? `<p class="agree">${o.note}</p>` : ""}${o.back ? `
<p class="foot"><a href="${esc(o.back)}">${esc(s.back)}</a></p>` : ""}`
  );
}

/** The sign-in step inside an app's browser (X, Instagram ...), where
 *  Google refuses: /start/open/<code> (start-flow.ts carryToBrowser). Out to
 *  the phone's own browser at this address (link), or a sign-in link by
 *  email that goes on to it (next). app: its name, null for another. */
export function inAppPageHTML(v: StartView, o: { app: string | null; link: string; next: string; idea: boolean; error: boolean }): string {
  const s = stringsOf(v.lang);
  const w = s.signIn;
  const browser = v.android ? "Chrome" : v.phone ? "Safari" : w.yourBrowser;
  const title = fill(w.inAppTitle, { browser });
  // Chrome by Android's intent link; where that isn't let through, the same page again
  const u = new URL(o.link);
  const chrome = `intent://${u.host}${u.pathname}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(o.link)};end`;
  const how = v.android ? `<p><a class="btn full" href="${esc(chrome)}">${esc(w.inAppOpen)}</a></p><p>${rich(w.inAppAndroid)}</p>` : `<p>${rich(w.inAppIos)}</p>`;
  return shell(
    v,
    title,
    `<h1>${esc(title)}</h1><p class="who">${esc(fill(w.inAppWhy, { app: o.app ?? w.thisApp }))}${o.idea ? ` ${esc(w.inAppIdea)}` : ""}</p>
${how}<p class="note">${esc(w.inAppCopy)}</p>${copyBox(s, o.link, { one: true })}
<div class="or">${esc(w.or)}</div>
<form method="post" action="/sign-in" class="mail"><input type="hidden" name="next" value="${esc(o.next)}"><input class="line" type="email" name="email" required maxlength="254" autocomplete="email" placeholder="you@example.com" aria-label="${esc(w.emailLabel)}"${o.error ? ' aria-invalid="true" aria-describedby="err"' : ""}>${
      o.error ? `<p class="err" id="err" role="alert">${esc(w.badEmail)}</p>` : ""
    }
<button class="btn plain full" type="submit" name="via" value="email">${esc(w.send)}</button></form>
<p class="agree">${agreeHTML(v.lang, w.agree)}</p>`,
    { script: copyScript(s) }
  );
}

/** ... and its messages: check your email, sign in as, expired */
export function signInMessageHTML(v: Pick<StartView, "brand" | "lang" | "path">, o: { title: string; line: string; /** Under the button, HTML (agreeHTML) */ agree?: string; button?: { label: string; action: string; fields?: Record<string, string> } }): string {
  const b = o.button;
  return shell(
    { nonce: "", phone: false, agree: "", ...v },
    o.title,
    `<h1>${esc(o.title)}</h1><p>${esc(o.line)}</p>${
      b
        ? `<form method="post" action="${esc(b.action)}">${Object.entries(b.fields ?? {})
            .map(([k, x]) => `<input type="hidden" name="${esc(k)}" value="${esc(x)}">`)
            .join("")}${o.agree ? AGREED_FIELD : ""}<button class="btn full" type="submit">${esc(b.label)}</button></form>`
        : ""
    }${o.agree ? `<p class="agree">${o.agree}</p>` : ""}`,
    { still: true }
  );
}

/** "You're in Acme", above the steps of someone who joined it */
const joined = (v: StartView, s: Strings) => (v.joined ? `<p class="in">${icon("check")}<span>${esc(fill(s.done.joined, { company: v.joined }))}</span></p>` : "");

/** /start/ai: which AI. more: the ones under Other */
export function aiPageHTML(v: StartView, o: { more?: boolean; draft?: string }): string {
  const s = stringsOf(v.lang);
  const hints: Record<string, string> = { claude: s.ai.claude, "gemini-app": s.ai.gemini, grok: s.ai.grok, poke: s.ai.text, pally: s.ai.text };
  const opt = (c: ClientGuide, hint = "", off = false) =>
    `<li><button class="opt" name="ai" value="${c.ref}"${off ? " disabled" : ""}><span class="tile">${logo(c.logo)}</span><span>${esc(c.name)}${hint ? `<small>${esc(hint)}</small>` : ""}</span>${o.more ? "" : icon("arrow")}</button></li>`;
  const first = big(v);
  const rest = CLIENTS.filter((c) => !c.unproven && !first.includes(c.ref));
  // On a phone: what works there, then the rest greyed out
  const off = rest.filter((c) => !worksHere(v, c));
  const list = o.more
    ? `<ul class="opts few">${rest.filter((c) => worksHere(v, c)).map((c) => opt(c, c.ref === "gemini-app" ? s.ai.us : "")).join("")}${off.map((c) => opt(c, s.ai.notOnPhone, true)).join("")}</ul>${
        v.phone ? `<p class="note">${rich(s.ai.onComputer, { url: `${v.brand.siteDomain}/start` })}</p>` : ""
      }`
    : `<ul class="opts">${first.map((ref) => opt(CLIENTS.find((x) => x.ref === ref)!, hints[ref])).join("")}<li><a class="opt" href="/start/ai?more=1">${esc(s.ai.other)}${icon("arrow")}</a></li></ul>`;
  return shell(v, s.ai.title, `${o.draft ?? ""}${joined(v, s)}<h1>${esc(s.ai.title)}</h1><form method="post" action="/start/ai">${list}</form>${o.more ? back(s, "/start/ai") : ""}`);
}

const copyBox = (s: Strings, text: string, o: { say?: boolean; install?: boolean; /** On one line, cut off: a long link */ one?: boolean } = {}) =>
  `<div class="copy${o.say ? " say" : ""}${o.one ? " one" : ""}"><code>${esc(text)}</code><button type="button" data-copy${o.install ? " data-install" : ""}>${esc(s.connect.copy)}</button></div>`;

/** The steps of one AI: as few as it needs */
function steps(v: StartView, s: Strings, guide: ClientGuide): string {
  const c = s.connect;
  const vars = { brand: v.brand.name, ai: guide.name };
  const url = startMcpUrl(v.brand);
  const p = (text: string, cls = "") => `<p${cls ? ` class="${cls}"` : ""}>${rich(text, vars)}</p>`;
  const open = (href: string, label: string, tab = true) => `<p><a class="btn" href="${esc(href)}"${tab ? ' target="_blank" rel="noopener"' : ""} data-install>${esc(label)}</a></p>`;
  if (!worksHere(v, guide)) {
    return `${guide.ref === "chatgpt" ? p(c.chatgptNeeds) : ""}${p(c.computer)}${copyBox(s, `${v.brand.siteDomain}/start`)}
<form method="post" action="/start/ai"><button class="btn plain" name="ai" value="claude">${esc(c.useClaude)}</button></form>`;
  }
  const address = `<p class="note">${esc(c.address)}</p>${copyBox(s, url)}`;
  const list = (...items: string[]) => `<ol>${items.map((x) => `<li>${rich(x, vars)}</li>`).join("")}</ol>`;
  const first = (href: string) => `<p class="note">${esc(fill(c.first, vars))} <a href="${href}" target="_blank" rel="noopener">${href.replace("https://", "")}</a></p>`;
  // Copied before the app opens over this page
  const copyThenOpen = (href: string) => `${p(c.copyFirst)}${copyBox(s, url)}${open(href, fill(s.done.open, vars))}`;
  if (guide.ref === "claude" || guide.ref === "claude-cowork") {
    const link = startClaudeUrl(v.brand, v.android);
    const here = !v.phone ? "" : (v.android ? `${p(c.claudeLink, "note")}${copyBox(s, link, { one: true, install: true })}` : p(c.claudeAgain, "note")) + p(c.claudePhone, "note");
    return `${open(link, fill(c.add, vars))}${p(c.claudeSteps)}${here}${p(c.claudeNote, "note")}<p class="note"><a href="/help?ai=claude#admin" target="_blank" rel="noopener">${esc(c.atWork)}</a></p><details><summary>${esc(c.address)}</summary>${copyBox(s, url)}</details>`;
  }
  if (guide.ref === "gemini-app") return `${p(c.geminiNeeds)}${copyThenOpen("https://gemini.google.com/customize/connectors")}${list(c.geminiAdd, c.geminiSave)}`;
  if (guide.ref === "grok") return `${copyThenOpen("https://grok.com/connectors")}${list(v.phone ? c.grokApp : c.grokWeb, c.grokAdd)}${v.phone ? p(c.grokElse, "note") : ""}`;
  if (guide.ref === "poke")
    return `${open(`https://poke.com/integrations/new?name=${encodeURIComponent(v.brand.name)}&url=${encodeURIComponent(url)}`, fill(c.add, vars))}${p(c.pokeSteps)}${first("https://poke.com/get-started")}`;
  if (guide.ref === "pally") return `${p(c.pallySay)}${copyBox(s, `Connect the MCP server ${url}`, { say: true, install: true })}${p(c.pallySteps)}${first("https://pally.com")}`;
  if (guide.ref === "chatgpt")
    return `${p(c.chatgptNeeds)}<form method="post" action="/start/ai"><p class="note">${esc(c.chatgptInstead)} <button class="as-link" name="ai" value="claude">${esc(c.useClaudeNow)}</button></p></form>
${open("https://chatgpt.com/plugins", c.chatgptButton)}<ol><li>${rich(c.chatgptStep1, vars)}</li><li>${rich(c.chatgptStep2, vars)}${copyBox(s, url)}</li><li>${rich(c.chatgptStep3, vars)}</li></ol>`;
  if (guide.ref === "claude-code")
    return `${p(c.terminal)}${copyBox(s, `claude mcp add --transport http --scope user ${v.brand.name} "${url}"\nclaude mcp login ${v.brand.name}`, { install: true })}${p(c.terminalNote, "note")}`;
  if (guide.ref === "cursor")
    return `${open(startCursorUrl(v.brand), fill(c.add, vars), false)}${p(c.cursorSteps)}<details><summary>${esc(c.cursorFile)}</summary>${copyBox(s, JSON.stringify({ mcpServers: { [v.brand.name]: { url } } }, null, 2))}</details>`;
  // The rest: what its guide copies (clients.ts, our own fixed text), with this flow's ref
  const started = (t: string) => t.replace(/(\/mcp\?ref=|%2Fmcp%3Fref%3D)[a-z0-9-]+/g, "$1start");
  const ours = (t: string) => inConfig(started(brandText(t, v.brand)), started).replace("id=openpolsia", `id=${v.brand.id}`);
  const tab = guide.add?.href.startsWith("https:") ? ' target="_blank" rel="noopener"' : "";
  const add = guide.add ? `<p><a class="btn" href="${ours(guide.add.href)}"${tab} data-install>${esc(guide.add.label)}</a></p>` : "";
  const english = v.lang === DEFAULT_LANG ? "" : p(c.english, "note");
  return `${add}${english}<p lang="en">${ours((v.phone && guide.connect.phone) || guide.connect.text)}</p>${guide.connect.box ? copyBox(s, ours(guide.connect.box), { install: !add }) : address}<p class="note"><a href="${guide.path}" target="_blank" rel="noopener">${esc(c.allSteps)}</a></p>`;
}

/** In an app's browser (X, Instagram ...) nobody is signed in
 *  to their AI: this page's address, for a real one (Pally needs none) */
const realBrowser = (v: StartView, s: Strings, guide: ClientGuide) =>
  v.inApp && worksHere(v, guide) && guide.ref !== "pally"
    ? `<p>${rich(s.connect.inApp, { browser: v.android ? "Chrome" : "Safari" })}</p>${copyBox(s, `https://${v.brand.siteDomain}${v.path}`, { one: true })}`
    : "";

/** /help (pages/help.ts) at this stop, in a tab of its own: the page waits for the connection */
const help = (s: Strings, ai: string | undefined, stop: string) =>
  `<a href="/help?ai=${ai === "claude-cowork" ? "claude" : ai === "claude" || ai === "chatgpt" || ai === "grok-bot" ? ai : "other"}#${stop}" target="_blank" rel="noopener">${esc(s.connect.stuck)}</a>`;

/** /start/connect/<ai>: its steps, then "Connected" by itself */
export function connectPageHTML(v: StartView, o: { guide: ClientGuide; draft?: string }): string {
  const s = stringsOf(v.lang);
  const title = fill(s.connect.title, { brand: v.brand.name, ai: o.guide.name });
  return shell(
    v,
    title,
    `${o.draft ?? ""}${joined(v, s)}<h1>${esc(title)}</h1>
${realBrowser(v, s, o.guide)}${steps(v, s, o.guide)}
<p class="wait" id="wait" role="status" data-ai="${o.guide.ref}" data-connected="${esc(s.connect.connected)}" data-stopped="${esc(s.connect.stopped)}"><i></i><span>${esc(s.connect.waiting)}</span><a href="/start/connect/${o.guide.ref}" id="check" hidden>${esc(s.connect.check)}</a><noscript><a href="/start/connect/${o.guide.ref}">${esc(s.connect.check)}</a></noscript></p>
<p class="foot"><a href="/start/ai">${esc(s.connect.another)}</a>${help(s, o.guide.ref, "connect")}</p>`,
    { script: copyScript(s) + WAIT_SCRIPT, wide: !!o.draft }
  );
}

/** The first week: short steps, each with a message to copy */
const planHTML = (s: Strings, plan: StartPlan | null) =>
  plan?.steps.length ? `<section class="plan"><h2>${esc(plan.title)}</h2><ol>${plan.steps.slice(0, PLAN_STEPS).map((x) => `<li>${esc(x.title)}${copyBox(s, x.message, { say: true })}</li>`).join("")}</ol></section>` : "";

/** Claude asks before each tool call until its founder sets the connector's
 *  tools to Always allow. Shown here: after Allow the browser goes straight
 *  back to Claude, so this is the first page of ours they see again. What
 *  still waits then: stripe-approval-link.ts LINK_ONLY_ACTIONS, and a post
 *  card (its confirm link, unless the founder's posting rule covers it:
 *  post-rule.ts); the page says what Claude is told: to ask first. */
const allowHTML = (v: StartView, s: Strings, vars: Record<string, string>) =>
  `<section class="allow"><h2>${esc(s.done.allow)}</h2>
<p><a class="btn plain less" href="${CLAUDE_CONNECTORS_URL}" target="_blank" rel="noopener">${esc(s.done.allowOpen)}</a></p><p>${rich(s.done.allowSteps, vars)}</p>${v.phone ? `<p class="note">${esc(s.done.allowPhone)}</p>` : ""}
<p class="note">${esc(s.done.allowSafe)}</p></section>`;

/** /start/done: connected; the first message, in the AI where a link can
 *  carry it. message: the draft's own (it can hold the company's name, so
 *  it is only copied, never put in a link). */
export function donePageHTML(v: StartView, o: { guide: ClientGuide | null; name: string; grow: boolean; message: string | null; plan?: StartPlan | null; draft?: string; /** Their new company, or the one of theirs they named */ company?: StartCompany | null; /** Something of theirs is live and daily ideas are off: the link that turns them on */ ideas?: string | null }): string {
  const s = stringsOf(v.lang);
  const vars = { brand: v.brand.name, ai: o.guide?.name ?? o.name };
  const own = fill(o.grow ? s.done.firstGrow : s.done.firstNew, vars);
  const c = o.company ?? null;
  // Theirs by an invite: the first message its inviter left, else a look around
  const theirs = c?.how === "join" && !o.message;
  if (c && theirs) o = { ...o, message: `${fill(s.done.joinUse, { ...vars, company: `"${c.name}" (${c.slug})` })} ${c.task || s.done.joinLook}` };
  // The company by name and slug: its name can be their own line, so this is
  // copied too, never in a link
  if (c && !o.message) o = { ...o, message: fill(c.how === "grow" ? s.done.growThis : c.how === "surprise" ? s.done.newSurprise : s.done.newIdea, { ...vars, company: c.how === "surprise" ? c.slug : `"${c.name}" (${c.slug})` }) };
  const title = c?.made ? s.done.ready : fill(s.done.title, vars);
  const open = o.guide?.ref === "claude" ? `https://claude.ai/new${o.message ? "" : `?q=${encodeURIComponent(own)}`}` : o.guide?.ref === "chatgpt" ? "https://chatgpt.com/" : "";
  const note = o.guide?.ref === "claude" ? s.done.claudeNote : o.guide?.ref === "chatgpt" || o.guide?.ref === "gemini-app" ? s.done.chatgptNote : "";
  const plan = planHTML(s, o.plan ?? null);
  return shell(
    v,
    title,
    `<span class="ok">${icon("check")}</span><h1>${esc(title)}</h1>${c ? `<p class="who">${esc(c.name)}</p>` : ""}
${c?.task && theirs ? `<p class="note">${esc(fill(s.done.joinBy, { by: c.by || c.name }))}</p>` : ""}
${o.guide?.ref === "claude" || o.guide?.ref === "claude-cowork" ? allowHTML(v, s, vars) : ""}<p>${esc(fill(s.done.paste, vars))}</p>${copyBox(s, o.message ?? own, { say: true })}
${open ? `<p><a class="btn" href="${esc(open)}" target="_blank" rel="noopener">${esc(fill(s.done.open, vars))}</a></p>` : ""}
${note ? `<p class="note">${rich(note, vars)}</p>` : ""}${o.ideas ? `<p><a class="btn plain less" href="${esc(o.ideas)}" target="_blank" rel="noopener">${esc(s.ideas.turnOn)}</a></p>` : ""}${o.draft && plan ? `<div class="pair"><div>${o.draft}</div>${plan}</div>` : (o.draft ?? "") + plan}
<p class="foot"><a href="/dashboard${c ? `/${esc(c.id)}` : ""}">${esc(s.done.dashboard)}</a><a href="/start/ai">${esc(s.connect.another)}</a>${help(s, o.guide?.ref, "nothing")}</p>`,
    { script: copyScript(s), wide: !!o.draft, both: !!plan }
  );
}

const js = (v: string) => JSON.stringify(v).replace(/</g, "\\u003c");

/** Copy buttons, and the install click noted (which AI, nothing else) */
const copyScript = (s: Strings) => `
(function () {
  var wait = document.getElementById("wait"), noted = false;
  function note() {
    if (noted || !wait) return;
    noted = true;
    navigator.sendBeacon("/api/start/install", wait.dataset.ai);
  }
  document.querySelectorAll("a[data-install]").forEach(function (a) { a.addEventListener("click", note); });
  document.querySelectorAll("[data-copy]").forEach(function (b) {
    b.addEventListener("click", function () {
      var code = b.parentNode.querySelector("code");
      function done() {
        b.textContent = ${js(s.connect.copied)};
        setTimeout(function () { b.textContent = ${js(s.connect.copy)}; }, 1600);
      }
      function select() { getSelection().selectAllChildren(code); }
      if (navigator.clipboard) navigator.clipboard.writeText(code.textContent).then(done, select); else select();
      if (wait) note();
    });
  });
})();
`;

/** Asks every 3 seconds for 2 minutes, then every 10, and stops after 20;
 *  not while the page is hidden, and at once when it is shown again. */
const WAIT_SCRIPT = `
(function () {
  var wait = document.getElementById("wait"), text = wait.querySelector("span"), check = document.getElementById("check");
  var began = Date.now(), timer = 0, asking = false;
  function stop() {
    wait.classList.add("off");
    text.textContent = wait.dataset.stopped;
    check.hidden = false;
  }
  function next() {
    clearTimeout(timer);
    var t = Date.now() - began;
    if (t > 1200000) return stop();
    timer = setTimeout(ask, t < 120000 ? 3000 : 10000);
  }
  function ask() {
    clearTimeout(timer);
    if (document.hidden || asking) return;
    asking = true;
    fetch("/api/start/status?ai=" + encodeURIComponent(wait.dataset.ai), { cache: "no-store" }).then(function (r) {
      asking = false;
      if (r.status === 401) return stop();
      return r.json().then(function (d) {
        if (!d.connected) return next();
        wait.classList.add("on");
        text.textContent = wait.dataset.connected;
        setTimeout(function () { location.assign("/start/done"); }, 700);
      });
    }).catch(function () { asking = false; next(); });
  }
  document.addEventListener("visibilitychange", function () { if (!document.hidden && wait.className === "wait") ask(); });
  next();
})();
`;
