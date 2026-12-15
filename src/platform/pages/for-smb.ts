// /for/smb: for small and medium businesses anywhere (the Dutch /mkb
// redirects here). First: the business becomes AI-native (site, customers,
// bookings, email, payments and phone in one place the team's own Claude
// runs); then what replacing the usual SaaS tools saves.
//
// Our side is the product's own: companies free, usage at cost + 10% from
// the wallet above the free allowance, domains at Cloudflare's price + 10%,
// a fee on sales (pricing.ts, public/pricing.html, price-pages.ts markers);
// the phone and video prices as on /capabilities (compare.ts). No monthly
// plan: there is none.
//
// Their side: SAAS_PRICES, one constant with the date checked. Written
// naming OpenPolsia like the other guides (brandText makes it Firmkit).
import { CLIENTS } from "./clients";
import { MARK, appLd, claudeAddUrl, esc, faqBlock, faqLd, floatsOf, hero, heroMock, icon, page, section, type FooterLinks } from "./site-kit";

/** Add to Claude, counted as this page's (?ref=smb) */
const SMB_ADD = esc(claudeAddUrl("smb"));

/** When SAAS_PRICES were read on the vendors' pages */
export const SAAS_PRICES_CHECKED = "9 December 2026";
/**
 * What a small business usually pays a month for each tool: the entry paid
 * plan, one user, billed monthly, in USD (Zendesk shows only its yearly
 * price). Sources, read 9 Dec 2026 (the pages show local currency by
 * country; where they showed euros from the Netherlands, the US price is
 * from a web search of the same page, marked "search"):
 *   HubSpot Starter: hubspot.com/pricing/crm ($10 a seat month-to-month,
 *     new customers; list price $20)
 *   Calendly Standard: calendly.com/pricing ($10 yearly, $12 monthly; also
 *     compare.ts, 8 Dec 2026)
 *   Mailchimp Essentials, 500 contacts: mailchimp.com/pricing/marketing
 *     (search: $13; the page showed €12.06)
 *   Squarespace Basic: squarespace.com/pricing (search: $25 monthly, $19
 *     yearly; the page showed €17)
 *   Typeform Basic: typeform.com/pricing ("USD 39 per month, billed monthly")
 *   Zendesk Support Team: zendesk.com/pricing ($19 an agent, billed
 *     yearly; search, the page redirects to zendesk.nl)
 *   Zapier Professional, 750 tasks: zapier.com/pricing ($29.99 monthly)
 *   Quo (OpenPhone) Starter: quo.com/pricing ($19 a user monthly)
 *   Linktree Starter: linktr.ee/s/pricing (search: $9 monthly since
 *     26 Oct 2026)
 *   Zoom Pro: zoom.us/pricing ("$16.99 /user/month · billed monthly")
 */
export const SAAS_PRICES: { need: string; tool: string; usd: number; ours: string }[] = [
  { need: "CRM", tool: "HubSpot Starter", usd: 10, ours: "Customer list and sales pipeline: usage" },
  { need: "Booking", tool: "Calendly Standard", usd: 12, ours: "Booking page: usage" },
  { need: "Newsletter", tool: "Mailchimp Essentials", usd: 13, ours: "Email at cost + 10%: 1,000 emails about $1.10" },
  { need: "Website", tool: "Squarespace Basic", usd: 25, ours: "Free" },
  { need: "Forms", tool: "Typeform Basic", usd: 39, ours: "Sign-up form free; other forms: usage" },
  { need: "Support inbox", tool: "Zendesk Support Team", usd: 19, ours: "Help page, contact form, assistant: usage" },
  { need: "Automations", tool: "Zapier Professional", usd: 29.99, ours: "Your AI does it; crons: usage" },
  { need: "Business phone", tool: "Quo Starter", usd: 19, ours: "Number $1.27 a month, about 2.5¢ a forwarded minute" },
  { need: "Link in bio", tool: "Linktree Starter", usd: 9, ours: "A page on your site: free" },
  { need: "Video calls", tool: "Zoom Pro", usd: 16.99, ours: "$0.0022 a person a minute" }
];
/** The stack's total a month, rounded to whole dollars */
export const SAAS_TOTAL_USD = Math.round(SAAS_PRICES.reduce((s, r) => s + r.usd, 0));
const usd = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const whole = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

/** Asking instead of clicking through tools */
const ASKS: [ask: string, instead: string][] = [
  ["Answer today's support emails.", "Helpdesk, inbox, notes"],
  ["Move Thursday's bookings to Friday and tell the clients.", "Booking tool, calendar, email"],
  ["Draft this month's newsletter; send it when I say yes.", "Newsletter tool, contact list"],
  ["Who paid last month, and who still owes us?", "Stripe, CRM, spreadsheet"]
];

const STEPS: [title: string, text: string][] = [
  ["Add OpenPolsia to Claude", "Once. Then invite your team by email."],
  ["Ask for it", "In Claude: “Make an intake form for new clients.”"],
  ["Live on your own domain", "Like tools.yourcompany.com. A few records at your current DNS provider; your DNS doesn't move."]
];

const CONTROL: string[] = [
  "Roles: member, admin and owner. Seats are free.",
  "Every change is recorded, with who made it.",
  "Live payments and posts wait for your OK.",
  "Deleted? Restorable for seven days.",
  "You pay the usage, up to a cap you choose."
];

const FAQ: [string, string][] = [
  ["What does it cost?", "{{COST_LINE}} Domains at Cloudflare's price + 10%, and a fee on sales: {{FEE_SALES}}. Claude itself is a separate plan from Anthropic. See <a href=\"/pricing\">pricing</a>."],
  ["Do we have to move everything?", "No. Claude uses Microsoft 365, Google and your bookkeeping through their own connectors, next to OpenPolsia's. Move a tool when its subscription is up."],
  [
    "Where is our data?",
    'At Cloudflare, encrypted. What is where and who gets what: the <a href="/security">security page</a>; the DPA is part of the terms (<a href="/dpa">/dpa</a>). Passwords and keys go by a one-time link, never through the chat.'
  ],
  ["Who can do what?", "A member builds apps and puts them live. An admin also manages settings, domains and the team. The owner handles the money. Every change is in the activity, with who made it."],
  ["What if we stop?", "You take along an export of your data, your repos, your files and your domain. And OpenPolsia is open source."]
];

export function forSmbPage(footer: FooterLinks): string {
  const claude = CLIENTS.find((c) => c.path === "/claude")!;
  const rows = SAAS_PRICES.map(
    (r) => `<tr><td><label><input type="checkbox" checked data-usd="${r.usd}">${r.need}</label></td><td>${r.tool}</td><td class="n">${usd(r.usd)}</td><td>${r.ours}</td></tr>`
  ).join("");
  const body = `
${hero({
  colors: ["#9ad3b4", "#2f5d46", "#0b1711"],
  chip: `<span class="tile">${icon("user")}</span><span>For small businesses</span><span class="plus">·</span><span class="us">${MARK}OpenPolsia</span>`,
  h1: "Run your whole business from Claude.",
  lead: "Site, customers, bookings, email, payments and phone in one place your AI runs and changes.",
  bullets: ["Ask once instead of clicking through five tools", "Live on your own domain", `Replaces about ${whole(SAAS_TOTAL_USD)} a month of tools`],
  ctas: `<a class="btn btn-w" href="${SMB_ADD}" target="_blank" rel="noopener">${icon("plug")}Add to Claude</a><a class="btn btn-o" href="#savings">What it saves${icon("arrow")}</a>`,
  hint: "Free to start. Your existing tools keep working.",
  visual: heroMock({
    client: "Claude",
    logo: claude.logo,
    ui: claude.ui,
    ask: "Move Thursday's bookings to Friday and tell the clients.",
    rows: [
      ["calendar", "queryAppDb", "4 bookings moved", "Thu → Fri", "ok"],
      ["mail", "sendMail", "Clients told", "4 emails sent", "ok"],
      ["chat", "listMail", "Replies come to you", "In your inbox", "ok"]
    ],
    floats: floatsOf([
      ["calendar", "Bookings"],
      ["mail", "Email"],
      ["pay", "Payments"],
      ["site", "Website"],
      ["files", "Forms"],
      ["domain", "Your domain"]
    ])
  })
})}
${section({
  h2: "Ask, don't click",
  sub: "Your whole business in one place your AI can run.",
  body: `<ul class="smb-asks">${ASKS.map(([a, i]) => `<li><span class="say">“${a}”</span><small>Today: ${i}</small></li>`).join("")}</ul>`
})}
${section({
  id: "savings",
  h2: "What it saves",
  body: `<div class="tbl"><div class="tbl-scroll"><table class="saas">
      <tr><th>You use</th><th>Typical tool</th><th>A month</th><th>On OpenPolsia</th></tr>
      ${rows}
    </table></div></div>
    <p class="saas-sum"><b>Typical stack: ~${whole(SAAS_TOTAL_USD)}/month → on OpenPolsia: usually a few dollars of usage.</b></p>
    <p class="saas-calc">Untick what you don't use. You save <b id="saas-m">${whole(SAAS_TOTAL_USD)}</b> a month, <b id="saas-y">${whole(SAAS_TOTAL_USD * 12)}</b> a year.</p>
    <p class="legal">Usage grows with volume: a site and 3 apps with 300,000 visits cost under $2 a month, 10,000 emails $11; the first {{FREE_ALLOWANCE_USD}} a month is free. Apps with code need a saved card. Plus a fee on sales and Claude's own plan (<a href="/pricing">pricing</a>). Their prices: the entry paid plan, 1 user, billed monthly (Zendesk: yearly), in USD, from the vendors' pricing pages on ${SAAS_PRICES_CHECKED}.</p>`
})}
${section({
  h2: "How it works",
  body: `<div class="grid g3">${STEPS.map(([t, p], i) => `<div class="card"><span class="num">${i + 1}</span><h3>${t}</h3><p>${p}</p></div>`).join("")}</div>`,
  cls: "smb-steps"
})}
${section({
  h2: "Move at your pace",
  body: `<p class="smb-p">Microsoft 365, Google and your bookkeeping stay; Claude uses them through their own connectors. Move a tool here when its subscription is up.</p>`
})}
${section({
  h2: "You stay in control",
  body: `<ul class="smb-list">${CONTROL.map((c) => `<li>${icon("check")}<span>${c}</span></li>`).join("")}</ul>`
})}
${section({ h2: "Questions", body: faqBlock(FAQ) })}
  <div class="band"><div class="wrap">
    <div><h2>Make your business AI-native</h2><p>Free to start. One job first? <a href="/for/social-media">Your socials</a>, <a href="/for/google">Google</a> or <a href="/for/website">a website</a>. Built for you? <a href="/for/agencies">For agencies</a>.</p></div>
    <a class="btn btn-ink" href="${SMB_ADD}" target="_blank" rel="noopener">${icon("plug")}Add to Claude</a>
  </div></div>
  <script>${SCRIPT}</script>`;
  const description = `Run your business from Claude: site, customers, bookings, email, payments and phone in one place. Replaces about ${whole(SAAS_TOTAL_USD)} a month of SaaS tools.`;
  return page({
    path: "/for/smb",
    title: "OpenPolsia for small businesses: run your business from Claude",
    description,
    body,
    footer,
    css: CSS,
    ld: [appLd("/for/smb", description), faqLd(FAQ)]
  });
}

/** The calculator: the ticked rows' total a month and a year */
const SCRIPT = `(function () {
  var boxes = document.querySelectorAll(".saas input");
  var fmt = function (n) { return "$" + Math.round(n).toLocaleString("en-US"); };
  function sum() {
    var s = 0;
    boxes.forEach(function (b) { if (b.checked) s += Number(b.getAttribute("data-usd")); });
    document.getElementById("saas-m").textContent = fmt(s);
    document.getElementById("saas-y").textContent = fmt(s * 12);
  }
  boxes.forEach(function (b) { b.addEventListener("change", sum); });
})();`;

const CSS = `
.smb-asks{list-style:none;margin-top:24px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;max-width:900px}
.smb-asks li{display:flex;flex-direction:column;gap:8px;background:var(--card);border:1px solid var(--rule);border-radius:14px;padding:14px 16px}
.smb-asks .say{font-family:var(--serif);font-size:17px;line-height:1.4;border-left:3px solid var(--forest);padding-left:10px}
.smb-asks small{color:var(--muted);font-size:13px}
.saas{min-width:680px}
.saas td.n{white-space:nowrap;font-variant-numeric:tabular-nums}
.saas label{display:flex;align-items:center;gap:8px;white-space:nowrap}
.saas input{display:none;accent-color:var(--forest);width:16px;height:16px}
.js .saas input{display:inline-block}
.saas-sum{font-size:18px;margin-top:18px;max-width:40em}
.saas-calc{display:none;color:var(--muted);margin-top:6px}
.js .saas-calc{display:block}
.smb-steps .card .num{margin-bottom:14px}
.smb-p{font-size:18px;line-height:1.55;margin-top:16px;max-width:36em}
.smb-list{list-style:none;margin-top:20px;display:grid;gap:12px;max-width:40em}
.smb-list li{display:flex;gap:12px;align-items:flex-start;font-size:17px;line-height:1.45}
.smb-list .ico{width:22px;height:22px;padding:3px;border-radius:50%;background:var(--leaf);color:var(--forest);stroke-width:3;margin-top:1px}
.band p a{color:var(--forest)}
@media (max-width:680px){.smb-asks{grid-template-columns:1fr}}
`;
