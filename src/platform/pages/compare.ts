// /capabilities: per capability, what OpenPolsia does next to the product
// most founders would use otherwise. One compact table; each row links to
// the capability's own page (capabilities.ts) where there is one.
//
// Our side: the code and the capability pages (capabilities.ts), checked
// 8 Dec 2026 (inbox, traffic rules, moves: 14 Dec). Only what is built and
// live. Ads are built and tested, not yet open to every company (ADS in
// wrangler.json): its row says so. The social inbox's Meta, WhatsApp and
// Google parts wait for those platforms' approval: not in the row yet.
//
// Their side: the vendors' own pages, read 8 Dec 2026 (the last three
// below on 14 Dec; also in Firmkit company files: research/capabilities-compare.md). Check them
// again before changing a row; prices change.
//   Vercel: vercel.com/pricing, vercel.com/docs/plans/hobby,
//     vercel.com/legal/terms (Hobby: personal or non-commercial use),
//     vercel.com/docs/cron-jobs/usage-and-pricing, vercel.com/docs/storage,
//     vercel.com/docs/deployments/environments,
//     vercel.com/docs/projects/transferring-projects
//   Google Workspace: workspace.google.com/pricing,
//     knowledge.workspace.google.com/admin/billing/understand-google-workspace-bills-and-charges (USD),
//     knowledge.workspace.google.com/admin/gmail/gmail-sending-limits-in-google-workspace
//   Cloudflare Registrar: cloudflare.com/products/registrar,
//     developers.cloudflare.com/registrar/faq
//   Stripe: stripe.com/pricing (US), stripe.com/nl/pricing (EEA)
//   Twilio: twilio.com/en-us/voice/pricing/us ("current as of October 2026"),
//     twilio.com/en-us/sms/pricing/us ("current as of November 2026"),
//     twilio.com/en-us/phone-numbers (100+ countries, Trust Hub),
//     help.twilio.com/articles/1260803965530 (A2P 10DLC fees)
//   Calendly: calendly.com/pricing, calendly.com/scheduling/calendar-connections,
//     calendly.com/help/how-to-include-cancel-and-reschedule-links-for-invitees,
//     calendly.com/help/how-to-schedule-with-video-conferencing
//   Zoom: zoom.us/pricing, support.zoom.com (vanity URL, KB0061540)
//   Buffer: buffer.com/pricing
//   Google Ads: business.google.com/us/resources/articles/how-much-google-ads-cost/,
//     business.google.com/us/google-ads/how-ads-work/,
//     support.google.com/google-ads/answer/10724817 (Performance Max),
//     support.google.com/adspolicy/answer/9703665 (advertiser verification)
//   Google Analytics: marketingplatform.google.com/about/analytics/,
//     support.google.com/analytics/answer/11397207 (cookies),
//     support.google.com/analytics/answer/7667196 (retention),
//     support.google.com/analytics/answer/11202874 (limits)
//   GitHub: github.com/pricing
//   Buffer (replies to comments): buffer.com/pricing (Community, every plan)
//   Cloudflare WAF: developers.cloudflare.com/waf/custom-rules (5 rules on
//     Free), cloudflare.com/plans (Pro $20 a month billed annually)
//   Vercel project transfer: vercel.com/docs/projects/transferring-projects
//     (Blob and integrations not moved)
//
// Written naming OpenPolsia (brandText renames it on firmkit.ai). Names
// only, no logos (nominative use); the legal line says so.

import { X_FROM_LABEL, X_LINK_POST_MICROS, X_NAME_READ_MICROS, X_POST_MICROS, X_POST_READ_MICROS, xPrice } from "../../capabilities/social/x-price";
import { appLd, claudeAddUrl, esc, faqBlock, faqLd, page } from "./site-kit";

/** Add to Claude, counted as this page's (?ref=capabilities) */
export const COMPARE_ADD = esc(claudeAddUrl("capabilities"));

export interface Compare {
  id: string;
  name: string;
  /** What OpenPolsia does, in one line */
  what: string;
  /** Its own page, when there is one (CAPABILITIES in capabilities.ts) */
  link?: string;
  /** The product most founders would use otherwise */
  rival: string;
  /** A tag after the name (not open to every company yet) */
  tag?: string;
  /** Our price, and theirs */
  price: [string, string];
}

export const COMPARES: Compare[] = [
  { id: "website", name: "Website &amp; apps", link: "/website", what: "Preview, live, rollback, a database per app, crons; a wrangler repo deploys as is", rival: "Vercel", price: ["Free; usage above {{FREE_ALLOWANCE_USD}} a month at cost + 10%", "Hobby $0, non-commercial only; Pro $20 per developer a month"] },
  { id: "traffic", name: "Traffic rules", link: "/website", what: 'A "block" list per app: header, user agent, country, path or IP get a 403 before your code runs', rival: "Cloudflare WAF", price: ["Included, up to 50 rules an app", "Free: 5 custom rules; Pro $20 a month (annual)"] },
  { id: "moves", name: "Moving apps", link: "/website", what: "An app and its data to another company, or from Cloudflare; big ones (5 GB of data and 20 GB of files) in the background while they serve; its Stripe account can come along", rival: "Vercel project transfer", price: ["Included", "Included; Blob stores and integrations don't move along"] },
  { id: "email", name: "Email", link: "/email", what: "The company's address and inbox; your AI drafts each reply", rival: "Google Workspace", price: ["Address free; your own domain with a saved card", "$7 per user a month (annual)"] },
  { id: "domains", name: "Domains", link: "/domains", what: "Buy one or bring yours; site, email and SSL set up on it", rival: "Cloudflare Registrar", price: ["The registrar's price + 10%", "At cost"] },
  { id: "payments", name: "Payments", link: "/payments", what: "A Stripe account in your name, per company or one for all you run alone; every live write waits for your click", rival: "Stripe directly", price: ["{{FEE_SALES}}", "2.9% + 30¢ (US cards), 1.5% + €0.25 (EEA cards)"] },
  { id: "phone", name: "Phone", what: "A number forwarded to your mobile, voicemail by email, calls from the company number", rival: "Twilio", price: ["Twilio's price + 10%: a US number $1.27 a month", "A US number $1.15 a month, plus minutes"] },
  { id: "booking", name: "Booking", link: "/booking", what: "A booking page from your weekly hours, invites, paid bookings", rival: "Calendly", price: ["Usage at cost + 10%", "Free: 1 event type; $10 per seat a month"] },
  { id: "meetings", name: "Video calls", what: "A room on your own domain, waiting room, notes after", rival: "Zoom", price: ["$0.0022 per person a minute", "Free: 40 minutes; Pro $14.16 a month"] },
  { id: "social", name: "Social posts", link: "/social", what: "Posts from your own accounts, each after your OK", rival: "Buffer", price: [`No charge per post; on X from ${X_FROM_LABEL} ${xPrice(X_POST_MICROS)}, with a link ${xPrice(X_LINK_POST_MICROS)}`, "Free: 3 channels; $5 per channel a month"] },
  { id: "inbox", name: "Social inbox", link: "/social#inbox", what: "Comments, mentions and DMs on Bluesky, Mastodon and Telegram, mentions on X; your AI drafts each answer, you approve", rival: "Buffer", price: [`Included; on X from ${X_FROM_LABEL} ${xPrice(X_POST_READ_MICROS)} a mention, ${xPrice(X_NAME_READ_MICROS)} a new person's name`, "Replies to comments on every plan; Free: 3 channels"] },
  { id: "ads", name: "Ads", tag: "Opening soon", what: "Your AI runs ads on our ad accounts; you approve each campaign", rival: "Google Ads directly", price: ["Network spend + 10%", "No fee: you pay for clicks"] },
  { id: "analytics", name: "Analytics", what: "Cookie-free visitor stats, sign-ups and sales on every site", rival: "Google Analytics", price: ["Included", "Free"] },
  { id: "repos", name: "Files &amp; repos", what: "Documents and Git repos with history and restore", rival: "GitHub", price: ["Included", "Free; Team $4 per user a month"] }
];

const CSS = `
.cmp-top{padding:72px 0 0}
.cmp-top h1{font-size:clamp(34px,4.6vw,54px);line-height:1.06;max-width:22ch}
.cmp-top .ctas{margin-top:24px}
.cmp table{table-layout:fixed;min-width:720px}
.cmp th:first-child,.cmp td:first-child{width:17%}
.cmp td small{display:block;color:var(--muted);font-size:13.5px;margin-top:2px}
.cmp tr{scroll-margin-top:16px}
.cmp .tag{font-family:var(--sans);font-size:12px}
.cmp .note{margin-top:12px}
`;

function compareRow(c: Compare): string {
  const name = c.link ? `<a href="${c.link}">${c.name}</a>` : c.name;
  return `<tr id="${c.id}"><td>${name}${c.tag ? ` <span class="tag dim">${c.tag}</span>` : ""}</td><td>${c.what}</td><td>${c.rival}</td><td>${c.price[0]}<small>${c.rival}: ${c.price[1]}</small></td></tr>`;
}

export function capabilitiesPage(): string {
  const faq: [string, string][] = [
    ["Why these products?", "Per capability, the one most founders would sign up for otherwise. Several do more than OpenPolsia; the price is what you pay for the basics."],
    ["Can I keep using them?", 'Yes. OpenPolsia works next to them, and some have a connector of their own for your AI: see <a href="/works-with">works with</a>.'],
    ["How current is this?", "Their side is from their own pricing and help pages, read on 8 and 14 December 2026. Prices change: check theirs before you buy."]
  ];
  const body = `
  <section class="cmp-top"><div class="wrap">
    <h1>OpenPolsia next to the usual tools</h1>
    <p class="sec-sub">Your AI does each of these through one connector, paid from one wallet. No extra sign-ups.</p>
    <div class="ctas"><a class="btn btn-ink" href="${COMPARE_ADD}" target="_blank" rel="noopener">Add to Claude</a></div>
  </div></section>
  <section class="sec cmp"><div class="wrap">
    <div class="tbl"><div class="tbl-scroll"><table><tr><th>Capability</th><th>OpenPolsia</th><th>The usual tool</th><th>Price</th></tr>${COMPARES.map(compareRow).join("")}</table></div></div>
    <p class="note">Coming from Cloudflare? <a href="/cloudflare">Move your Workers</a>.</p>
  </div></section>
  <section class="sec"><div class="wrap"><h2>Questions</h2>${faqBlock(faq)}</div></section>
  <section class="band"><div class="wrap"><div><h2>Add OpenPolsia to Claude</h2><p>All of the above, in the AI you already use.</p></div><div class="ctas"><a class="btn btn-ink" href="${COMPARE_ADD}" target="_blank" rel="noopener">Add to Claude</a></div></div></section>
  <div class="wrap"><p class="legal">Product names are their owners' trademarks, named only to compare. OpenPolsia is not affiliated with or endorsed by them. Their side: their own pages, read on 8 and 14 December 2026.</p></div>`;
  const description = "Per capability, what your AI does through OpenPolsia next to Vercel, Google Workspace, Cloudflare, Stripe, Twilio, Calendly, Zoom, Buffer, Google Ads and more.";
  return page({ path: "/capabilities", title: "OpenPolsia compared: website, email, domains, payments, phone, social, ads", description, body, css: CSS, ld: [appLd("/capabilities", description), faqLd(faq)] });
}
