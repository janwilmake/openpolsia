// /si-domain: "Can I register a .si domain if I don't live in Slovenia?", and
// what one costs here. Asked for by the domains work (plans/eu-domains.md):
// .si is open to every founder since 20 Dec 2026 (OPENPROVIDER_OPEN).
//
// The registry's side, read 21 Dec 2026 on Register.si's own pages:
//   register.si/en/general-terms/ (holder: a natural or legal person, no
//   residence rule; 2 to 63 characters; 1 to 5 years; 30 days of quarantine;
//   WHOIS shows only the email address of a private person),
//   register.si/en/allowed-characters/,
//   register.si/en/tips/registrar-and-registrant-transfers (authinfo code).
// Our side: openprovider.ts (ENDINGS.si), domain-openprovider.ts, requestTransferOut
// in domain-sales.ts (the code within 5 days), the terms.
// SI_PRICE_USD is what domainStatus "price" gave on 21 Dec 2026 (Openprovider's
// price + 10%): check it again when Openprovider's prices change.
//
// Written naming OpenPolsia (brandText renames it on firmkit.ai).
import { AI_WEBSITE_CSS } from "./claude-website";
import { appLd, faqBlock, faqLd, page, type FooterLinks } from "./site-kit";

const PATH = "/si-domain";
/** The day the registry's pages and our price were read, as the page says it */
export const SI_CHECKED = "21 December 2026";
export const SI_PRICE_USD = "11.79";

const TERMS = "https://www.register.si/en/general-terms/";
const CHARS = "https://www.register.si/en/allowed-characters/";
const MOVE = "https://www.register.si/en/tips/registrar-and-registrant-transfers";
const out = (href: string, text: string) => `<a href="${href}" target="_blank" rel="noopener">${text}</a>`;
const GET_STARTED = `<a class="btn btn-ink" href="/start">Get started</a>`;

/** [what, the registry's rule, here] */
const ROWS: [string, string, string][] = [
  ["Who can have one", "Any person or company. The registry's terms set no rule about where you live", "The same"],
  ["What you give", "Name, address, email and phone. No ID or tax number", "The same; you confirm the email address first"],
  ["What others see", "For a private person, only the email address in the public lookup (WHOIS)", "The same"],
  ["The name", "2 to 63 characters: letters, digits and hyphens, also č, š and ž", "The same"],
  ["Paid for", "1 to 5 years at a time", "1 year at a time, renewed from your usage wallet 35 days before the end"],
  ["Price a year", "Set by each registrar", `$${SI_PRICE_USD} plus VAT where due: our registrar's price + 10%`],
  ["Not renewed", "30 days of quarantine: still yours to renew, then deleted", "Renewed by itself unless you turn that off"],
  ["Leaving", "With an authinfo code from your registrar", "Ask on your domains page: the code comes by email within 5 days"]
];

const FAQ: [string, string][] = [
  ["Can I register a .si domain if I don't live in Slovenia?", `Yes. Register.si's ${out(TERMS, "general terms")} allow any person or company, and ask no Slovenian address or tax number.`],
  ["What does a .si domain cost here?", `$${SI_PRICE_USD} a year plus VAT where due, on ${SI_CHECKED}. It is our registrar's price plus 10%, shown before you pay, and the renewal follows that price.`],
  ["Is my name and address public?", "For a private person, the registry shows only your email address. For a company, its details can be shown."],
  ["Can I pay for more than one year?", "Not here: one year at a time, renewed by itself. The registry allows up to five, so another registrar may offer that."],
  ["Can I use it for email too?", 'Yes: website, apps on subdomains and email on the same domain. Email and apps other than your website need a saved card. See <a href="/domains">own domain</a>.'],
  ["When is .si the wrong choice?", "When your customers will type the name from memory and expect .com, or when they are all in one country that has its own ending. A short, clear name matters more than the ending."]
];

const STEPS: [string, string][] = [
  ["Ask your AI to check the name", "“Is mystudio.si free, and what does it cost?”"],
  ["Pay on the page it gives you", "You check the holder's details, accept the registry's terms and pay. Nothing is bought before that."],
  ["It goes on your website", "Registered in your name, then put on your site with SSL, with and without www."]
];

export function siDomainPage(footer: FooterLinks): string {
  const description = `Yes, from anywhere: Register.si asks no Slovenian address. What you give, what others see, the rules and $${SI_PRICE_USD} a year here, with sources.`;
  const body = `
  <section class="cw-top"><div class="wrap">
    <h1>Can I get a .si domain if I don't live in Slovenia?</h1>
    <p class="sec-sub">Yes. The .si registry accepts any person or company, with a name, address, email and phone. Here it costs $${SI_PRICE_USD} a year and goes straight onto your website.</p>
  </div></section>
  <section class="sec cw"><div class="wrap">
    <h2>The rules, and how it works here</h2>
    <div class="tbl"><div class="tbl-scroll"><table><tr><th></th><th>Register.si, the registry</th><th>Buying it on OpenPolsia</th></tr>${ROWS.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</table></div></div>
    <p class="legal">From Register.si's ${out(TERMS, "general terms")}, its ${out(CHARS, "allowed characters")} and its ${out(MOVE, "page about transfers")}, read ${SI_CHECKED}. Our registrar is Openprovider (Hosting Concepts B.V., the Netherlands), in the holder's name; see our <a href="/terms">terms</a>.</p>
  </div></section>
  <section class="sec"><div class="wrap">
    <h2>Step by step</h2>
    <ol class="cw-steps">${STEPS.map(([h, p]) => `<li><b>${h}</b><p>${p}</p></li>`).join("")}</ol>
    <div class="ctas" style="margin-top:22px">${GET_STARTED}</div>
  </div></section>
  <section class="sec"><div class="wrap"><h2>Questions</h2>${faqBlock(FAQ)}<p class="note">More: <a href="/domains">own domain</a>, <a href="/website">websites</a>, <a href="/pricing">pricing</a>.</p></div></section>
  <section class="band"><div class="wrap"><div><h2>A website on your own .si</h2><p>Free to start, no card.</p></div><div class="ctas">${GET_STARTED}</div></div></section>`;
  return page({
    path: PATH,
    title: "Can I get a .si domain from outside Slovenia? | OpenPolsia",
    description,
    body,
    footer,
    css: AI_WEBSITE_CSS,
    ld: [appLd(PATH, description), faqLd(FAQ)]
  });
}
