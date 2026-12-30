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
  /** Codex, allowed before only when it could do less: why it asks again */
  codexAgain?: boolean;
  /** Their companies that hold customer data (customer-data.ts): for each a
   *  choice, nothing chosen beforehand: confirm the sentence, or leave it
   *  out (this AI is refused there). None: the page is without any of it */
  attest?: { id: string; name: string; text: string }[];
  /** Under them: it is their word */
  attestNote?: string;
}

/** The choice's field on the form, with the company's id behind it: "yes" or "no" */
export const DPA_FIELD = "dpa:";
const DPA_CSS = `.dpa{border:2px solid var(--forest);border-radius:16px;padding:16px 18px;margin:20px 0}
.dpa h2{font:700 20px/1.25 var(--serif);margin-bottom:6px;overflow-wrap:anywhere}
.dpa fieldset{border:0;padding:0;margin:14px 0 0;min-width:0}
.dpa legend{font-weight:600;padding:0 0 8px;overflow-wrap:anywhere}
.dpa label{display:flex;gap:12px;align-items:flex-start;border:1px solid var(--rule);border-radius:12px;background:var(--card);color:var(--ink);padding:12px 14px;margin-bottom:8px;cursor:pointer;overflow-wrap:anywhere}
.dpa label:hover,.dpa label:has(:checked){border-color:var(--forest)}
.dpa label:has(:checked){background:var(--leaf)}
.dpa label span{min-width:0}
.dpa input{width:20px;height:20px;margin:1px 0 0;flex:none;accent-color:var(--forest)}
.dpa small{display:block;font-size:14px;color:var(--muted)}
.dpa .note{margin:12px 0 0}
`;

/** For each company that holds customer data: confirm, or leave it out */
function dpaHTML(list: NonNullable<ConsentView["attest"]>, note: string): string {
  const one = list.length === 1;
  const choice = (id: string, value: "yes" | "no", title: string, text: string) =>
    `<label><input type="radio" name="${esc(DPA_FIELD + id)}" value="${value}" required><span><b>${title}</b><small>${esc(text)}</small></span></label>`;
  return `<div class="dpa"><h2>${one ? `Use this app with ${esc(list[0].name)}?` : "Use this app with these companies?"}</h2>
<p>${one ? "It only works" : "They only work"} with AI accounts covered by a data processing agreement (DPA).</p>${list
    .map(
      (c) => `<fieldset${one ? ` aria-label="${esc(c.name)}"` : ""}>${one ? "" : `<legend>${esc(c.name)}</legend>`}${choice(c.id, "yes", "Confirm", c.text)}${choice(c.id, "no", "Leave it out", `This app gets only the name of ${c.name}, none of its data. The rest works, and you can confirm later.`)}</fieldset>`
    )
    .join("")}<p class="note">${esc(note)} It counts 180 days.</p></div>`;
}

const CODEX_AGAIN =
  "Why again? When you allowed Codex before, it couldn't charge or refund in your Stripe account, add keys, or buy domains, phone numbers or ads. Now it can, so we ask you again.";

/** brand: the host's (brand.ts), for the name at the top; the
 *  request (hidden fields, the client, where it goes back) never changes. */
export function consentPageHTML(v: ConsentView, brand: Brand): string {
  const host = esc(v.redirectHost);
  const sub = v.known ? "Known app (Claude)" : v.verifiedHost ? `Name from ${esc(v.verifiedHost)}` : "Name chosen by the app, not checked";
  const list = (items: string[]) => `<ul class="can">${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`;
  const access = v.chatgpt ? CHATGPT_ACCESS : { short: ACCESS_SHORT, items: ACCESS_ITEMS, note: ACCESS_NOTE };
  const title = `Connect ${v.clientName}`;
  const asks = v.attest?.length ? v.attest : null;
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
${v.codexAgain ? `<div class="box">${esc(CODEX_AGAIN)}</div>` : ""}
<p>${esc(ACCESS_INTRO)}</p>${list(access.short)}
<details><summary>Everything it can do</summary>${list(access.items)}</details>
<p class="note">${access.note.map(esc).join("<br>")}</p>
${formHTML(v.hidden, `${asks ? dpaHTML(asks, v.attestNote || "") : ""}${as}<button type="submit" name="decision" value="allow" class="btn full">Allow</button><button type="submit" name="decision" value="deny" class="btn plain less full"${asks ? " formnovalidate" : ""}>Cancel</button>`)}
<p class="agree">${CONSENT_AGREE_HTML}</p>`,
    { still: true, css: asks ? CSS + DPA_CSS : CSS, cls: "connect" }
  );
}
