// /capabilities: per capability, what OpenPolsia does next to the product
// most founders would use otherwise. DRAFT.
//
// Our side: the code and the capability pages (capabilities.ts), checked
// 8 Dec 2026. Only what is built and live; built but waiting on a third
// party (a network's review) is "wait". Ads are built and tested, not yet
// open to every company (ADS in wrangler.json): the section says so.
//
// Their side: the vendors' own pages, read 8 Dec 2026 (also in
// research/capabilities-compare.md). Check them again before changing a
// row; prices change.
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
//
// Written naming OpenPolsia (brandText renames it on firmkit.ai). Names
// only, no logos (nominative use); the legal line says so.

import { appLd, faqBlock, faqLd, icon, page, urlFor, type FooterLinks } from "./site-kit";

/** Add to Claude, counted as this page's (?ref=capabilities) */
export const COMPARE_ADD = `https://claude.ai/customize/connectors?modal=add-custom-connector&amp;connectorName=Open%20Polsia&amp;connectorUrl=${encodeURIComponent(urlFor("capabilities"))}`;

/** yes, no, partly, or built and waiting on someone else */
export type Mark = "yes" | "no" | "part" | "wait";
export type Cell = [Mark, string];

export interface Compare {
  id: string;
  name: string;
  /** What it is, in one line */
  what: string;
  /** Its own page, when there is one */
  link?: string;
  rival: string;
  /** Why this rival, in a few words */
  why: string;
  /** A tag after the name (not open to every company yet) */
  tag?: string;
  rows: [string, Cell, Cell][];
}

/** The first row of every table: the OpenPolsia angle */
const SIGNUP = "Sign-up and bill";
const OURS: Cell = ["yes", "None extra: your AI does it, paid from one wallet"];
const OWN = (what = "Its own account and bill"): Cell => ["no", what];

export const COMPARES: Compare[] = [
  {
    id: "website",
    name: "Website &amp; apps",
    what: "Hosting for the website and apps your AI builds: preview, live, rollback, data, jobs.",
    link: "/website",
    rival: "Vercel",
    why: "the usual host for sites built with AI coding tools, with previews and rollback like ours",
    rows: [
      [SIGNUP, OURS, OWN()],
      ["Preview of every change", ["yes", "Every deploy, tested by your AI"], ["yes", "Every push and pull request"]],
      ["Rollback", ["yes", "One step"], ["yes", "Instant rollback"]],
      ["Code", ["part", "Static sites and Workers: TypeScript, npm packages; a wrangler repo deploys as is. No Next.js server"], ["yes", "Next.js and other frameworks, Node.js functions"]],
      ["Deploy from Git", ["part", "Import a repo with its history, git push; your AI deploys"], ["yes", "On every push from GitHub, GitLab, Bitbucket"]],
      ["Database", ["yes", "One per app, with restore"], ["part", "Postgres and Redis through partners (Neon, Supabase, Upstash)"]],
      ["Scheduled jobs", ["yes", "Crons down to every minute, and scripts, per app"], ["yes", "100 per project; once a day on Hobby"]],
      ["Sign-up form", ["yes", "Saves sign-ups, no code, also without a card"], ["no", "Bring your own"]],
      ["Own domain, SSL", ["yes", "Free SSL, apps on subdomains"], ["yes", "Free certificates"]],
      ["Visitor stats", ["yes", "Cookie-free, on every site"], ["yes", "Web Analytics; 50,000 events a month on Hobby"]],
      ["How many", ["yes", "Up to 500 apps a company (with a card)"], ["yes", "200 projects on Hobby"]],
      ["Hand it to a client", ["yes", "Invite them as owner: one step"], ["yes", "Transfer a project by code"]],
      ["Price", ["yes", "Website free, also commercial; usage above {{FREE_ALLOWANCE_USD}} a month at cost + 10%; no monthly fee"], ["part", "Hobby $0, personal and non-commercial only; Pro $20 per developer a month, $20 usage included"]]
    ]
  },
  {
    id: "email",
    name: "Email",
    what: "The company's address and inbox; your AI reads it and drafts replies.",
    link: "/email",
    rival: "Google Workspace",
    why: "the most common business email for small companies",
    rows: [
      [SIGNUP, OURS, OWN()],
      ["Address", ["yes", "name@openpolsia.app from day one; your own domain with a card"], ["yes", "On your own domain"]],
      ["Replies", ["yes", "Your AI drafts each one; sent when you approve"], ["part", "Gemini in Gmail helps you write"]],
      ["Sending", ["part", "20 a day per company from your AI, 200 once you have paid"], ["yes", "2,000 a day per user"]],
      ["Mail apps", ["no", "Your AI reads it; no IMAP yet"], ["yes", "Gmail on the web and phone"]],
      ["Email from your apps", ["yes", "Confirmations and invites, each logged"], ["part", "Through its SMTP relay, set up by you"]],
      ["Newsletter", ["yes", "To confirmed sign-ups; you approve each send"], ["part", "Mail merge, 1,500 a day"]],
      ["Calendar, docs, meetings", ["part", "Company documents; booking and meetings as apps"], ["yes", "Calendar, Docs, Drive, Meet"]],
      ["Price", ["yes", "Address free; your domain with a saved card; app email as usage"], ["yes", "Business Starter $7 per user a month (annual), $8.40 monthly"]]
    ]
  },
  {
    id: "domains",
    name: "Domains",
    what: "Buy a domain or bring yours; site, email and SSL set up on it.",
    link: "/domains",
    rival: "Cloudflare Registrar",
    why: "we register through it, and it sells at cost: the fairest price check",
    rows: [
      [SIGNUP, OURS, OWN("A Cloudflare account")],
      ["Buy one", ["yes", "Your AI checks the name; bought on your yes, in your name"], ["yes", "In its dashboard"]],
      ["Set up", ["yes", "Website, apps, email and SSL records set for you"], ["part", "Its DNS; you add the records"]],
      ["Bring your own", ["yes", "Any provider: Cloudflare in one click, or a few records"], ["yes", "Transfer it in"]],
      ["WHOIS privacy", ["yes", "Where the registry allows it"], ["yes", "Redaction, on by default"]],
      ["Renewal", ["yes", "From your wallet, about 35 days early"], ["yes", "Auto-renew"]],
      ["Price", ["part", "Cloudflare's price + 10%, renewals too"], ["yes", "At cost: what the registry and ICANN charge"]]
    ]
  },
  {
    id: "payments",
    name: "Payments",
    what: "Checkouts, payment links and prices in your site, on the company's own Stripe account.",
    link: "/payments",
    rival: "Stripe directly",
    why: "we run on Stripe; the alternative is your own account",
    rows: [
      [SIGNUP, ["yes", "Your AI makes the account; you finish Stripe's ID check"], ["yes", "Sign up at Stripe, ID check"]],
      ["Set up", ["yes", "Products, prices, payment links, checkout in your site, by your AI"], ["part", "You or a developer wire it into the site"]],
      ["Test mode", ["yes", "In every preview"], ["yes", "Test mode"]],
      ["Live changes", ["yes", "Every live write waits for your click"], ["part", "Restricted keys limit what a key may do"]],
      ["Dashboard", ["part", "Stripe's Express dashboard"], ["yes", "The full Stripe Dashboard"]],
      ["VAT on your sales", ["no", "Not yet"], ["yes", "Stripe Tax, 0.5% a transaction"]],
      ["Payouts", ["yes", "Stripe pays out to your bank"], ["yes", "Stripe pays out to your bank"]],
      ["Price", ["part", "On sales: {{FEE_SALES}}; no monthly fee"], ["yes", "2.9% + 30¢ (US cards), 1.5% + €0.25 (standard EEA cards); no monthly fee"]]
    ]
  },
  {
    id: "phone",
    name: "Phone",
    what: "A business number: forwarded to your mobile, voicemail by email, calls from the company number.",
    rival: "Twilio",
    why: "the best-known phone API, and what our phone runs on: the honest price check",
    rows: [
      [SIGNUP, OURS, OWN("Its own account, card and console")],
      ["Numbers", ["yes", "US local without paperwork; other countries with Twilio's paperwork, done with your AI"], ["yes", "100+ countries; regulatory verification in its Trust Hub"]],
      ["US texting registration (A2P 10DLC)", ["part", "Your AI files it with you; the registration fees apply"], ["part", "You file it: brand $4.50–46 once, campaign $15 once + $1.50–10 a month"]],
      ["Forward calls to your mobile", ["yes", "Announced as a company call; press 1 to take it"], ["part", "Build it yourself: code or a Studio flow"]],
      ["Voicemail", ["yes", "Written out, emailed to you"], ["part", "Build it yourself; transcription $0.05 a minute"]],
      ["Opening hours", ["yes", "Voicemail outside them"], ["part", "Build it yourself"]],
      ["Call log", ["yes", "A private page: calls, voicemails, texts"], ["yes", "In its console"]],
      ["Call me first", ["yes", "Your phone rings, then the customer, from the company number"], ["part", "Build it yourself"]],
      ["Texts", ["part", "Incoming texts by email"], ["yes", "Send and receive by API"]],
      ["Programmable", ["part", "The phone app is code in your company: your AI changes it; apps can call and text"], ["yes", "Voice, SMS, SIP and more, all by API"]],
      ["Scale", ["part", "Low-risk calling countries; a daily spend cap, $10 to start"], ["yes", "Any volume, worldwide"]],
      ["Price", ["yes", "Twilio's price + 10%: a US local number $1.27 a month; a forwarded call (two legs) about 2.5¢ a minute"], ["yes", "US local number $1.15 a month; calls in $0.0085, out $0.014 a minute; texts $0.0083 a segment + carrier fees"]]
    ]
  },
  {
    id: "booking",
    name: "Booking",
    what: "A booking page from your weekly hours, with invites, reminders and paid bookings.",
    link: "/booking",
    rival: "Calendly",
    why: "the booking link most people already know",
    rows: [
      [SIGNUP, OURS, OWN()],
      ["Booking page", ["yes", "On your own site and domain"], ["yes", "A calendly.com link, or embedded"]],
      ["Your rules", ["yes", "Weekly hours, time between, notice, how far ahead"], ["yes", "Availability, buffers, notice"]],
      ["Busy times", ["part", "From your calendar's secret iCal address"], ["yes", "Google, Outlook, Exchange; up to 6 calendars on Standard"]],
      ["Invites, cancel link, reminder", ["yes", "All included"], ["yes", "Cancel links on every plan; reminders from Standard"]],
      ["Paid bookings", ["yes", "Stripe Checkout holds the time while they pay"], ["yes", "Stripe or PayPal, from Standard"]],
      ["Video call", ["yes", "A room per booking, with the meetings app"], ["yes", "Zoom, Google Meet, Teams links"]],
      ["Team scheduling", ["no", "Not built"], ["yes", "On Teams"]],
      ["Price", ["yes", "An app with a database: usage at cost + 10%, with a saved card"], ["yes", "Free: 1 event type; Standard $10 per seat a month (annual), $12 monthly"]]
    ]
  },
  {
    id: "meetings",
    name: "Video calls",
    what: "A call room on your own domain, with a waiting room, recording on request and notes after.",
    rival: "Zoom",
    why: "the default for video calls with clients",
    rows: [
      [SIGNUP, OURS, OWN()],
      ["Room", ["yes", "At /meet on your own domain"], ["part", "A zoom.us link; yourcompany.zoom.us from Business"]],
      ["Waiting room", ["yes", "You let guests in"], ["yes", "Every plan"]],
      ["People in a call", ["part", "Up to 10"], ["yes", "100 on Basic and Pro"]],
      ["Length", ["yes", "No limit per call; 1,000 person-minutes a day per company"], ["yes", "40 minutes on Basic, 30 hours on Pro"]],
      ["Recording", ["yes", "Only when a host turns it on; everyone sees it and can stop it"], ["yes", "Cloud recording from Pro, 10 GB"]],
      ["After the call", ["yes", "Notes and a follow-up email draft, from a recorded call"], ["yes", "AI Companion summaries, unlimited on paid plans"]],
      ["Apps", ["no", "In the browser"], ["yes", "Desktop and phone apps"]],
      ["Price", ["yes", "$0.0022 per person per minute (30 minutes for two: about 13¢); recording $0.011 a minute"], ["yes", "Basic: 40-minute meetings; Pro $14.16 per user a month (annual), $16.99 monthly"]]
    ]
  },
  {
    id: "social",
    name: "Social posts",
    what: "Posts your AI writes, out from your own accounts when you approve, now or scheduled.",
    link: "/social",
    rival: "Buffer",
    why: "the usual scheduler for small businesses",
    rows: [
      [SIGNUP, ["yes", "None extra: you connect your own accounts once"], OWN()],
      ["Live today", ["yes", "LinkedIn profiles, X, Bluesky, Threads, Mastodon, Telegram, Discord"], ["yes", "LinkedIn, X, Bluesky, Threads, Mastodon, Instagram, Facebook, TikTok, YouTube Shorts, Pinterest, Google Business Profile"]],
      ["Instagram, Facebook Pages, TikTok, YouTube, Pinterest, LinkedIn pages", ["wait", "Built; waiting for each network's app review (TikTok: private posts until then)"], ["yes", "Live"]],
      ["Telegram, Discord", ["yes", "A channel each"], ["no", "Not listed"]],
      ["Approval", ["yes", "Every post waits for your OK"], ["part", "On Team"]],
      ["Scheduling", ["yes", "At a time you approve; move or delete it later"], ["yes", "A queue per channel"]],
      ["Colleagues", ["yes", "Their own accounts; they approve by email"], ["yes", "Unlimited users on Team"]],
      ["Writing", ["yes", "Your AI writes from your site and plans"], ["yes", "AI assistant on every plan"]],
      ["Numbers", ["yes", "Views, clicks and sign-ups per post; visits per network"], ["yes", "Analytics; more from Essentials"]],
      ["Price", ["yes", "No charge per post"], ["yes", "Free: 3 channels, 10 scheduled posts each; Essentials $5 per channel a month (annual)"]]
    ]
  },
  {
    id: "ads",
    name: "Ads",
    tag: "Opening soon",
    what: "Your AI writes and runs ads on our ad accounts; you approve each campaign.",
    rival: "Google Ads directly",
    why: "the network most small businesses start with, at no fee",
    rows: [
      ["Status", ["wait", "Built and tested on Google, Meta, Microsoft and Snapchat; opening to companies"], ["yes", "Open"]],
      [SIGNUP, ["yes", "None at the networks: our ad accounts, one ID check"], OWN("Its own account; advertiser verification")],
      ["Networks", ["yes", "Google, Microsoft (Bing), Meta (Facebook, Instagram), Snapchat; TikTok pending"], ["part", "Google's own: Search, YouTube, Display, Gmail, Maps, Discover"]],
      ["Writing the ads", ["yes", "Your AI, from your site"], ["yes", "Google's suggestions, Performance Max"]],
      ["Control", ["yes", "Each campaign approved by your click; a total cap, a kill switch"], ["yes", "Daily budgets you set"]],
      ["Optimizing", ["part", "Numbers every 15 minutes; stops at your cap"], ["yes", "Bidding, audiences, full reporting"]],
      ["Budget", ["part", "From €20 a day per company, rising with history"], ["yes", "No minimum"]],
      ["Price", ["part", "Network spend + 10% (+ VAT); the unused part comes back to your ad balance"], ["yes", "No fee: you pay for clicks, views or impressions"]]
    ]
  },
  {
    id: "analytics",
    name: "Analytics",
    what: "Visitor stats on every site and app, with sign-ups and sales next to them.",
    rival: "Google Analytics",
    why: "the free default on most websites",
    rows: [
      [SIGNUP, OURS, OWN("A Google account and its tag on your site")],
      ["Setup", ["yes", "On by default, every site and app"], ["part", "Add its tag"]],
      ["Cookies", ["yes", "None, and no IP address stored"], ["part", "Sets cookies (_ga); EU visitors' consent first"]],
      ["Visits, pages, sources, countries", ["yes", "Per app"], ["yes", "Per property"]],
      ["Per link and network", ["yes", "Visits and sign-ups per ?ref= link"], ["yes", "UTM campaigns"]],
      ["Sign-ups and sales", ["yes", "Next to the visits"], ["part", "Set up as events and conversions"]],
      ["AI crawlers and bots", ["yes", "Counted apart, page by page"], ["no", "Known bots left out"]],
      ["Funnels, audiences", ["no", "Not built"], ["yes", "Explorations, funnels, audiences, BigQuery export"]],
      ["History", ["part", "Daily numbers for 90 days"], ["yes", "2 or 14 months"]],
      ["Price", ["yes", "Included"], ["yes", "Free; Analytics 360 on request"]]
    ]
  },
  {
    id: "repos",
    name: "Files &amp; repos",
    what: "The company's documents and Git repositories, with history and restore.",
    rival: "GitHub",
    why: "where most code and repos live",
    rows: [
      [SIGNUP, OURS, OWN()],
      ["Documents", ["yes", "Your AI reads and writes them; 100 MB of files free, with a card billed per MB per day"], ["part", "Files live in repos"]],
      ["Repos", ["yes", "2 free, unlimited with a card"], ["yes", "Unlimited private repos on Free"]],
      ["Bring a repo", ["yes", "With its history: every branch and tag"], ["yes", "git push"]],
      ["Clone and push", ["yes", "By short-lived links"], ["yes", "Always"]],
      ["Restore a version", ["yes", "Into the live files, one step, undo kept"], ["part", "Revert a commit"]],
      ["Pull requests, issues, CI", ["no", "Not built"], ["yes", "Actions: 2,000 minutes a month on Free"]],
      ["Price", ["yes", "Included"], ["yes", "Free; Team $4 per user a month"]]
    ]
  }
];

const MARK_TEXT: Record<Mark, string> = { yes: "✓", no: "–", part: "Partial", wait: "Pending" };
/** A mark and its note; a price is the text alone */
const cell = ([m, note]: Cell, price = false) =>
  price ? `<td>${note}</td>` : `<td><span class="${m === "wait" ? "part" : m}">${m === "wait" ? icon("clock") : ""}${MARK_TEXT[m]}</span>${note ? ` <small>${note}</small>` : ""}</td>`;

const CSS = `
.cmp-top{padding:72px 0 0}
.cmp-top h1{font-size:clamp(34px,4.6vw,54px);line-height:1.06;max-width:22ch}
.cmp-top .ctas{margin-top:24px}
.jump{display:flex;flex-wrap:wrap;gap:8px;margin-top:28px}
.jump a{font-size:13.5px;text-decoration:none;padding:6px 12px;border-radius:999px;border:1px solid var(--rule);background:var(--card);color:var(--ink)}
.jump a:hover{border-color:var(--forest)}
.cmp{padding:56px 0 0;scroll-margin-top:16px}
.cmp h2{font-size:clamp(24px,2.6vw,32px);display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.cmp h2 .tag{font-family:var(--sans);font-size:12px}
.cmp .what{color:var(--muted);margin-top:6px}
.cmp .tbl{margin-top:16px}
.cmp table{table-layout:fixed;min-width:620px}
.cmp th:first-child,.cmp td:first-child{width:24%}
.cmp td small{color:var(--muted);font-size:13.5px}
.cmp td .yes,.cmp td .no,.cmp td .part{font-size:14px}
.cmp tr.price td{background:var(--leaf);font-size:14px}
.cmp .note{margin-top:8px}
`;

function compareSection(c: Compare): string {
  const head = `<tr><th></th><th>OpenPolsia</th><th>${c.rival}</th></tr>`;
  const rows = c.rows
    .map(([what, ours, theirs]) => {
      const price = what === "Price";
      return `<tr${price ? ' class="price"' : ""}><td>${what}</td>${cell(ours, price)}${cell(theirs, price)}</tr>`;
    })
    .join("");
  return `<section class="cmp" id="${c.id}"><div class="wrap">
    <h2>${c.name}${c.tag ? ` <span class="tag dim">${c.tag}</span>` : ""}</h2>
    <p class="what">${c.what}</p>
    <div class="tbl"><div class="tbl-scroll"><table>${head}${rows}</table></div></div>
    <p class="note">Why ${c.rival}: ${c.why}.${c.link ? ` More: <a href="${c.link}">${c.name.toLowerCase()}</a>.` : ""}</p>
  </div></section>`;
}

export function capabilitiesPage(footer: FooterLinks): string {
  const faq: [string, string][] = [
    ["Why these products?", "Per capability, the one most founders would sign up for otherwise. Where it does more than OpenPolsia, the table says so."],
    ["Can I keep using them?", 'Yes. OpenPolsia works next to them, and some have a connector of their own for your AI: see <a href="/works-with">works with</a>.'],
    ["How current is this?", "Their side is from their own pricing and help pages, read on 8 December 2026. Prices change: check theirs before you buy."]
  ];
  const body = `
  <section class="cmp-top"><div class="wrap">
    <h1>OpenPolsia next to the usual tools</h1>
    <p class="sec-sub">Your AI does each of these through one connector, paid from one wallet. No extra sign-ups.</p>
    <div class="ctas"><a class="btn btn-ink" href="${COMPARE_ADD}" target="_blank" rel="noopener">Add to Claude</a></div>
    <nav class="jump" aria-label="Capabilities">${COMPARES.map((c) => `<a href="#${c.id}">${c.name}</a>`).join("")}</nav>
  </div></section>
${COMPARES.map(compareSection).join("\n")}
  <section class="sec"><div class="wrap"><h2>Questions</h2>${faqBlock(faq)}</div></section>
  <section class="band"><div class="wrap"><div><h2>Add OpenPolsia to Claude</h2><p>All of the above, in the AI you already use.</p></div><div class="ctas"><a class="btn btn-ink" href="${COMPARE_ADD}" target="_blank" rel="noopener">Add to Claude</a></div></div></section>
  <div class="wrap"><p class="legal">Product names are their owners' trademarks, named only to compare. OpenPolsia is not affiliated with or endorsed by them. Their side: their own pages, read on 8 December 2026.</p></div>`;
  const description = "Per capability, what your AI does through OpenPolsia next to Vercel, Google Workspace, Cloudflare, Stripe, Twilio, Calendly, Zoom, Buffer, Google Ads and more.";
  return page({ path: "/capabilities", title: "OpenPolsia compared: website, email, domains, payments, phone, social, ads", description, body, footer, css: CSS, ld: [appLd("/capabilities", description), faqLd(faq)] });
}

