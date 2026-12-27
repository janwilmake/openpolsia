// The page of /oauth/authorize (mcp-oauth.ts), where an outside agent
// (Claude Code, claude.ai, ...) asks to use the founder's companies, in the
// look of the start flow (start-pages.ts): Allow, for everyone, with who
// asks, where the access goes and what it can do. In English: it is what
// people agree to; only whose account it is for, right above Allow, is in
// their own language. Nothing is asked before it (16 December 2026): the
// founder's AI asks about their first company in the chat (onboarding.ts).
//
// Shown only to the signed-in founder. No company is picked here (each MCP
// session works on one, see mcp-account.ts). There is one access level (full,
// decision of 6 December 2026). No script; the form posts to /oauth/consent
// (same-origin only, see isCrossSiteWrite in worker.ts). Everything from the
// client (its name, where it sends people back) is escaped, and a name the
// app chose itself is marked as unchecked: what the founder can trust is
// where the access goes (the redirect host).
import type { Brand } from "../../platform/brand";
import { shell } from "../../platform/pages/start-pages";
import { esc } from "../../platform/pages/site-kit";
import { DEFAULT_LANG, agreeEnglish, fill, langTag, stringsOf, type Lang } from "../../platform/strings";

const CSS = `
.connect h1{font-size:clamp(28px,5vw,38px);margin-bottom:20px}
.connect main{padding-top:clamp(24px,6vh,64px)}
.box{border:1px solid #f0c36d;background:#fff6e0;border-radius:12px;padding:12px 16px;margin-bottom:16px;overflow-wrap:anywhere}
@media (prefers-color-scheme:dark){.box{border-color:#8a6d2b;background:#2a2414}}
.to{overflow-wrap:anywhere}
.can{padding-left:20px;margin-bottom:12px}
.can li{margin-bottom:4px}
.connect .as{color:var(--ink);font-size:16px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px 16px;border-top:1px solid var(--rule);margin:20px 0 4px;padding-top:16px}
.as span{min-width:0;overflow-wrap:anywhere}
.as a{flex:none;padding:7px 16px;border:1px solid var(--rule);border-radius:999px;color:inherit;font-size:15px;text-decoration:none}
.as a:hover{border-color:var(--muted)}
details .can{margin:10px 0 0;color:var(--muted);font-size:15px}
`;

/** The authorization request, signed (mcp-oauth.ts), as hidden fields */
type Hidden = Record<string, string>;
const hiddenHTML = (h: Hidden) =>
  Object.entries(h)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("");
const formHTML = (hidden: Hidden, body: string) => `<form method="post" action="/oauth/consent">${hiddenHTML(hidden)}${body}</form>`;
const view = (brand: Brand) => ({ brand, lang: DEFAULT_LANG, nonce: "", phone: false, path: "", agree: "" });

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
/** The same for a ChatGPT connection (mcp-chatgpt.ts): no payments or
 *  refunds of its own, no adding of keys, no buying. OpenAI's reviewers read
 *  this page next to the tools ChatGPT has. */
export const CHATGPT_ACCESS = {
  short: ["Start companies, run sites and apps", "Read and send your company's email", "Set up Stripe payments for your sites and apps", "Set up your domain, manage files"],
  items: [
    "Start companies and switch between them",
    "Build, deploy and run websites and apps, with databases and scheduled jobs",
    "Read and send email from your company's address",
    "Set up payments for your customers, in your own Stripe account",
    "Put your sites and email on your own domain",
    "Keep documents, files and Git repos",
    "Move or delete keys your apps use, without seeing them",
    "Show your numbers and what waits for your approval"
  ],
  note: ["It can't charge or refund in your Stripe account itself, add keys, or buy domains, phone numbers or ads. Apps it builds can charge your customers, and refund them where you allowed that app to.", "What it runs can use your credit, and your saved card if auto-recharge is on, within your limits. Most of a deleted company can be restored for 7 days."]
};
/** Under the buttons: the terms' own conditions (terms: 18 or older;
 *  Firmkit company files: research/promises-check.md). Relative links: the page is on the brand's
 *  own site. */
export const CONSENT_AGREE_HTML = agreeEnglish("By allowing,");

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
  /** Who is signed in, their language, and where another account signs in
   *  (back to this page) */
  account: { email: string; lang: Lang; other: string };
  /** Signed for Allow */
  hidden: Hidden;
  error?: string;
  /** ChatGPT (allowPageIsChatGpt): what it can do is less */
  chatgpt?: boolean;
  /** Their companies that hold customer data (customer-data.ts): one box
   *  each, the sentence to tick; unticked, this AI is refused there */
  attest?: { id: string; text: string }[];
  /** Under the boxes: it is their word */
  attestNote?: string;
}

/** brand: the host's (brand.ts), for the name at the top; the
 *  request (hidden fields, the client, where it goes back) never changes. */
export function consentPageHTML(v: ConsentView, brand: Brand): string {
  const host = esc(v.redirectHost);
  const sub = v.known ? "Known app (Claude)" : v.verifiedHost ? `Name from ${esc(v.verifiedHost)}` : "Name chosen by the app, not checked";
  const list = (items: string[]) => `<ul class="can">${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`;
  const access = v.chatgpt ? CHATGPT_ACCESS : { short: ACCESS_SHORT, items: ACCESS_ITEMS, note: ACCESS_NOTE };
  const title = `Connect ${v.clientName}`;
  const s = stringsOf(v.account.lang);
  const as = `<p class="as" lang="${langTag(v.account.lang)}"><span>${esc(fill(s.signIn.signedInAs, { email: v.account.email }))}</span><a href="${esc(v.account.other)}">${esc(s.invite.other)}</a></p>`;
  return shell(
    view(brand),
    title,
    `<h1>${esc(title)}</h1>
<p class="who">${sub}</p>
<p class="to">Sends you back to <strong>${host}</strong></p>
${v.webRedirect && !v.known ? `<div class="box">Access goes to <strong>${host}</strong>. Only allow it if you just connected an app on that site.</div>` : ""}
${v.error ? `<div class="box" role="alert">${esc(v.error)}</div>` : ""}
<p>${esc(ACCESS_INTRO)}</p>${list(access.short)}
<details><summary>Everything it can do</summary>${list(access.items)}</details>
<p class="note">${access.note.map(esc).join("<br>")}</p>
${formHTML(v.hidden, `${v.attest?.length ? `<div class="box"><p>Your companies that hold customer data work with this app only if you tick their box (you can do it later):</p>${v.attest
      .map((t) => `<p><label><input type="checkbox" name="attest" value="${esc(t.id)}"> ${esc(t.text)}</label></p>`)
      .join("")}<p class="note">${esc(v.attestNote || "")}</p></div>` : ""}${as}<button type="submit" name="decision" value="allow" class="btn full">Allow</button><button type="submit" name="decision" value="deny" class="btn plain less full">Cancel</button>`)}
<p class="agree">${CONSENT_AGREE_HTML}</p>`,
    { still: true, css: CSS, cls: "connect" }
  );
}
