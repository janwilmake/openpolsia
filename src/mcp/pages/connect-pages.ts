// The pages of /oauth/authorize (mcp-oauth.ts), where an outside agent
// (Claude Code, claude.ai, ...) asks to use the founder's companies, in the
// look of the start flow (start-pages.ts). One thing a page:
//
//   what do you want to do   someone with no company yet only, in the
//   one line about it        visitor's language, with Skip (start-flow.ts asksFirstCompany)
//   Allow                    for everyone: who asks, where the access goes,
//                            what it can do. In English: it is what people agree to
//
// Shown only to the signed-in founder. No company is picked here (each MCP
// session works on one, see mcp-account.ts). There is one access level (full,
// decision of 6 December 2026). No script; every form posts to /oauth/consent
// (same-origin only, see isCrossSiteWrite in worker.ts). Everything from the
// client (its name, where it sends people back) is escaped, and a name the
// app chose itself is marked as unchecked: what the founder can trust is
// where the access goes (the redirect host).
import type { Brand } from "../../platform/brand";
import type { Onboarding } from "../../platform/onboarding";
import { line, shell, type AnswerError } from "../../platform/pages/start-pages";
import { esc, icon } from "../../platform/pages/site-kit";
import { DEFAULT_LANG, stringsOf, type Lang } from "../../platform/strings";

const CSS = `
.foot button{border:0;background:none;padding:6px 0;font:inherit;color:var(--muted);text-decoration:underline;text-underline-offset:3px;cursor:pointer}
.foot button:hover{color:var(--ink)}
.connect h1{font-size:clamp(28px,5vw,38px);margin-bottom:20px}
.connect main{padding-top:clamp(24px,6vh,64px)}
.box{border:1px solid #f0c36d;background:#fff6e0;border-radius:12px;padding:12px 16px;margin-bottom:16px;overflow-wrap:anywhere}
@media (prefers-color-scheme:dark){.box{border-color:#8a6d2b;background:#2a2414}}
.to{overflow-wrap:anywhere}
.can{padding-left:20px;margin-bottom:12px}
.can li{margin-bottom:4px}
details .can{margin:10px 0 0;color:var(--muted);font-size:15px}
`;

/** The authorization request, signed (mcp-oauth.ts), as hidden fields */
type Hidden = Record<string, string>;
const hiddenHTML = (h: Hidden) =>
  Object.entries(h)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("");
const formHTML = (hidden: Hidden, body: string) => `<form method="post" action="/oauth/consent">${hiddenHTML(hidden)}${body}</form>`;
const view = (brand: Brand, lang: Lang) => ({ brand, lang, nonce: "", phone: false, path: "", agree: "" });

// ---------- The questions ----------

/** The pages with a line: a new company, or the one they have */
export type LinePage = "new" | "grow";
/** Where someone is in the questions, with what they typed and for which
 *  page: all of it only in the form, so Back and an error keep it */
export interface Ask {
  page: "choose" | LinePage;
  typed: LinePage;
  text: string;
}
const askFields = (a: Ask): Hidden => ({ page: a.page, typed: a.typed, onboarding_text: a.text });

/** A question. hidden: signed for the questions only, it allows nothing. */
export function askPageHTML(a: Ask, o: { hidden: Hidden; brand: Brand; lang: Lang; error?: AnswerError }): string {
  const s = stringsOf(o.lang).start;
  const skip = `<button name="step" value="skip">${esc(s.skip)}</button>`;
  const show = (title: string, fields: Hidden, body: string) => shell(view(o.brand, o.lang), title, `<h1>${esc(title)}</h1>${formHTML({ ...o.hidden, ...fields }, body)}`, { still: true, css: CSS });
  if (a.page === "choose") {
    const opt = (page: LinePage, label: string) => `<li><button class="opt" name="step" value="${page}">${esc(label)}${icon("arrow")}</button></li>`;
    return show(s.choose, askFields(a), `<ul class="opts">${opt("new", s.chooseNew)}${opt("grow", s.chooseGrow)}</ul><p class="foot">${skip}</p>`);
  }
  const isNew = a.page === "new";
  // The first button is what Enter in the line does
  return show(
    isNew ? s.idea : s.grow,
    { page: a.page, typed: a.page },
    `${line(isNew ? s.ideaHint : s.growHint, a.typed === a.page ? a.text : "", o.error ? s[o.error] : "")}
<button class="btn full" name="onboarding" value="${isNew ? "idea" : "existing"}">${esc(s.next)}</button>
${isNew ? `<div class="or">${esc(s.or)}</div><button class="btn plain full" name="onboarding" value="surprise">${esc(s.surprise)}</button>` : ""}
<p class="foot"><button name="step" value="choose">${esc(s.back)}</button>${skip}</p>`
  );
}

// ---------- Allow ----------

/** What a connected agent can do: in short, and all of it */
export const ACCESS_INTRO = "For all your companies, it can:";
export const ACCESS_SHORT = ["Start companies, run sites and apps", "Read and send your company's email", "Take and refund Stripe payments", "Manage domains, files and keys"];
export const ACCESS_ITEMS = [
  "Start companies and switch between them",
  "Build, deploy and run websites and apps, with databases and scheduled jobs",
  "Read and send email from your company's address",
  "Take payments with Stripe, and refund them",
  "Put your sites and email on your own domain",
  "Keep documents, files and Git repos",
  "Store keys your apps use, without seeing them",
  "Show your numbers and what waits for your approval"
];
/** What limits it, only what is always so: the approval is a click, or a yes
 *  in the chat with the founder's own switch (confirm-in-chat.ts); an app's
 *  own charges: no approval (stripe-proxy.ts APP_GATED); purchases
 *  on the saved card: agent-spend.ts; what a restore doesn't bring back:
 *  company-trash.ts notBack. */
export const ACCESS_NOTE = ["Live Stripe charges and refunds it makes itself wait for your approval. Apps it builds can charge your customers.", "With your card saved, it can buy within your spending limits. Most of a deleted company can be restored for 7 days."];
/** The same for Muse's connection: websites without code, files and email
 *  (mcp-no-money.ts MUSE_TOOLS) */
const NO_MONEY_SHORT = ["Start companies, run websites without code", "Read and send your company's email", "Keep documents and files"];
const NO_MONEY_ITEMS = [
  "Start companies and switch between them",
  "Build and put live websites without code: pages, forms, sign-up lists",
  "Read and send email from your company's address",
  "Keep documents and files",
  "Show your numbers and the email that waits for your approval"
];
const NO_MONEY_NOTE = ["Apps with code, payments, phone, ads, domains, keys and your wallet: only with another AI such as Claude."];
/** Under the buttons: the terms' own conditions (terms: 18 or older;
 *  research/promises-check.md). Relative links: the page is on the brand's
 *  own site. */
export const CONSENT_AGREE_HTML =
  'By allowing, you agree to the <a href="/terms" target="_blank" rel="noopener">Terms</a> and the <a href="/privacy" target="_blank" rel="noopener">Privacy policy</a>, and confirm you are 18 or older.';

export interface ConsentView {
  clientName: string;
  /** Where the client sends the founder back (host, or the scheme of a native app) */
  redirectHost: string;
  /** The client's own address when it identified itself with a metadata document */
  verifiedHost?: string;
  /** It sends the founder back to claude.ai or claude.com */
  known?: boolean;
  /** It sends the founder back to a website (https, not this computer) */
  webRedirect?: boolean;
  /** It gets no tools about money (Muse) */
  noMoney?: boolean;
  /** Signed for Allow */
  hidden: Hidden;
  error?: string;
  /** What they said about their first company: stored with Allow only */
  answer?: Onboarding | null;
  /** Back to the questions: where they were, with fields signed for those */
  back?: { hidden: Hidden; ask: Ask } | null;
}

/** brand: the host's (brand.ts), for the name at the top; the
 *  request (hidden fields, the client, where it goes back) never changes. */
export function consentPageHTML(v: ConsentView, brand: Brand): string {
  const host = esc(v.redirectHost);
  const sub = v.known ? "Known app (Claude)" : v.verifiedHost ? `Name from ${esc(v.verifiedHost)}` : "Name chosen by the app, not checked";
  const list = (items: string[]) => `<ul class="can">${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`;
  const a = v.answer;
  const answer: Hidden = a ? { onboarding: a.method, onboarding_text: a.text ?? a.link ?? "" } : {};
  const title = `Connect ${v.clientName}`;
  return shell(
    view(brand, DEFAULT_LANG),
    title,
    `<h1>${esc(title)}</h1>
<p class="who">${sub}</p>
<p class="to">Sends you back to <strong>${host}</strong></p>
${v.webRedirect && !v.known ? `<div class="box">Access goes to <strong>${host}</strong>. Only allow it if you just connected an app on that site.</div>` : ""}
${v.error ? `<div class="box" role="alert">${esc(v.error)}</div>` : ""}
<p>${esc(ACCESS_INTRO)}</p>${list(v.noMoney ? NO_MONEY_SHORT : ACCESS_SHORT)}
<details><summary>Everything it can do</summary>${list(v.noMoney ? NO_MONEY_ITEMS : ACCESS_ITEMS)}</details>
<p class="note">${(v.noMoney ? NO_MONEY_NOTE : ACCESS_NOTE).map(esc).join("<br>")}</p>
${formHTML({ ...v.hidden, ...answer }, `<button type="submit" name="decision" value="allow" class="btn full">Allow</button><button type="submit" name="decision" value="deny" class="btn plain less full">Cancel</button>`)}
<p class="agree">${CONSENT_AGREE_HTML}</p>
${v.back ? formHTML({ ...v.back.hidden, ...askFields(v.back.ask) }, `<p class="foot"><button name="step" value="back">${esc(stringsOf(DEFAULT_LANG).start.back)}</button></p>`) : ""}`,
    { still: true, css: CSS, cls: "connect" }
  );
}
