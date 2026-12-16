// The three doors: one page per job a local business comes to us for
// (/for/social-media, /for/seo, /for/website), written like an agency's
// page: what the owner gets, not how it works. Each sells one job, then
// "Also included" links the other two, then the plans (pricingBlock, only
// here: the home page shows no prices). /for/hiring (hiringPage) is built
// the same way for businesses that need to hire; not a door: no "Also
// included" either way, linked from the footer. /for/smb (smbPage) is the
// overview: the four, a card each, and the form. The CTA is the home page's
// waiting-list form, the same fields (joinForm; POST /waitlist, waitlist.ts
// keeps the logic). English only, like /for/smb.
//
// Every line is something the product does today. Posts: the networks
// NETWORK_STATUS calls live; replies to comments and DMs: the inbox's
// networks (guides.ts INBOX_NETWORKS); both named only in a FAQ answer.
// Google Business Profile (social-gbp.ts, inbox-gbp.ts) is built but waits
// for Google's API access: its lines say "Soon" until GBP_LIVE is true.
// Search basics are the sites' own (app-seo.ts, app-pagespeed.ts). No
// results, numbers or guarantees.
import { NETWORK_STATUS } from "./capabilities";
import { stringsOf } from "../strings";
import { MARK, NETWORK_LOGOS, appLd, esc, faqBlock, faqLd, hero, icon, page, section, type FooterLinks } from "./site-kit";

/** The waiting list's form as on the home page (public/mcp.html: the same
 *  fields, label and button; POST /waitlist, "url" and the empty "op_hp":
 *  waitlist.ts). Also /for/teams' (for-teams.ts), with JOIN_CSS */
export function joinForm(placeholder: string): string {
  const s = stringsOf("en").landing;
  return `<form class="join" method="post" action="/waitlist">
      <input type="hidden" name="lang" value="en">
      <div class="hp" aria-hidden="true"><label>Leave this empty <input name="op_hp" tabindex="-1" autocomplete="off"></label></div>
      <label class="vh" for="w-url">${esc(s.url)}</label>
      <input id="w-url" name="url" type="text" inputmode="url" autocomplete="url" autocapitalize="off" spellcheck="false" required maxlength="300" placeholder="${esc(placeholder)}">
      <button class="cta" type="submit">${esc(s.cta)}<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg></button>
    </form>`;
}

/** The agency's plans (EUR a month, excl. VAT), as the founder set them;
 *  the top one is "from", on request. The same prices for marketing and
 *  for hiring */
export const PLANS = { start: 400, growth: 800, proFrom: 1500 } as const;
/** The one-off starter before the monthly plans (EUR, excl. VAT); it counts
 *  toward the first month when they continue within STARTER_CREDIT_DAYS */
export const STARTER = 1000;
export const STARTER_CREDIT_DAYS = 30;
const eur = (n: number) => `€${n.toLocaleString("en-US")}`;

interface Plans {
  sub: string;
  /** Start, Growth and the top one: [name, what it gets you, the calls] */
  tiers: [[string, string, string], [string, string, string], [string, string, string]];
  small: string;
  /** The do-it-yourself line (/start), gone while there is a waiting list (price-pages.ts) */
  diy: boolean;
}

const MARKETING_PLANS: Plans = {
  sub: "We handle your marketing. You run your business.",
  tiers: [
    ["Start", "One area handled for you: your socials, Google and AI answers, or your website.", "A call every month."],
    ["Growth", "More of your marketing handled, plus ads that bring in customers.", "A call every two weeks."],
    ["Pro", "For bigger businesses: more locations, bigger ad budgets, more of everything.", "Price on request."]
  ],
  small: "Prices excl. VAT. Cancel monthly. Ad budget not included.",
  diy: true
};

/** The plans: "Get started" to the page's form (#w-url), "Talk to us" to
 *  /call (Jan's booking page) for the top one, the small print */
function pricingBlock(p: Plans, starter: string): string {
  const join = `<a class="pr-cta" href="#w-url">Get started</a>`;
  const prices = [eur(PLANS.start), eur(PLANS.growth), `from ${eur(PLANS.proFrom)}`];
  const tiers = p.tiers.map(
    ([name, what, call], i) =>
      `<div class="pr-tier"><h3>${name}</h3><p class="pr-price"><b>${prices[i]}</b> a month</p><p>${what}</p><p class="pr-call">${call}</p>${i < 2 ? join : `<a class="pr-cta" href="/call">Talk to us</a>`}</div>`
  );
  return `<section class="pricing" id="pricing">
    <h2>Prices</h2>
    <p class="pr-sub">${p.sub}</p>
    <div class="pr-starter"><div><h3>Start with a one-off: <b>${eur(STARTER)}</b></h3><p>${starter}</p><p class="pr-call">If you continue monthly within ${STARTER_CREDIT_DAYS} days, the ${eur(STARTER)} counts toward your first month.</p></div>${join}</div>
    <div class="pr-tiers">${tiers.join("")}</div>
    <p class="pr-small">${p.small}</p>${p.diy ? `<!--if:diy-->\n    <p class="pr-diy">Prefer to do it yourself with your own AI? <a href="/start">Free to start, pay only for usage.</a></p><!--/if:diy-->` : ""}
  </section>`;
}

/** Google Business Profile works (GBP_CLIENT_ID set after Google's access:
 *  docs/gbp-api-access.md). Until then its lines say "Soon". */
const GBP_LIVE = false;
const soon = (t: string) => (GBP_LIVE ? t : `${t} <span class="soon">Soon</span>`);

/** "A, B and C" */
const and = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

interface Door {
  path: string;
  /** Its card under "Also included" on the other doors */
  name: string;
  short: string;
  ic: string;
  colors: [string, string, string];
  title: string;
  description: string;
  h1: string;
  lead: string;
  bullets: string[];
  placeholder: string;
  /** What we handle */
  gets: string[];
  /** The one-off starter: what it gets them (pricingBlock) */
  starter: string;
  /** A section before it: how it starts */
  start?: { h2: string; items: string[] };
  /** One line under What we handle */
  note?: string;
  faq: [string, string][];
  /** Who it's for, in the chip (default: local businesses) */
  chip?: string;
  /** The line under the form */
  hint?: string;
  /** How we work (default HOW) */
  how?: string[];
}

const HOW: string[] = [
  "Paste your website or social page.",
  "We get to know your business on a call.",
  "We do the work, faster and more affordable because we use AI. You approve from your phone."
];

/** One line under How we work on every page built by doorPage (the three
 *  doors and /for/hiring): what we learn stays the client's (their
 *  company's files, which any AI they connect reads) */
export const KEEP_LINE = "Everything we learn about your business stays yours: in your own files, ready for any AI you use.";

const AFTER: [string, string] = ["What happens after I sign up?", "You're on the waiting list. We take on businesses one by one and email you when it's your turn."];

function doors(inbox: string[]): Door[] {
  const nets = NETWORK_STATUS.filter((n) => n.status === "live").map((n) => NETWORK_LOGOS[n.id].name);
  return [
    {
      path: "/for/social-media",
      name: "Your socials",
      short: "Show up every week",
      ic: "social",
      colors: ["#ffb4a3", "#c2413a", "#33090a"],
      title: "Social media for local businesses, done for you | OpenPolsia",
      description: "We post for your business every week, so customers keep seeing you. Nothing goes out without your OK, and people who comment or message hear back.",
      h1: "Your socials, every week.",
      lead: "Your business shows up every week, without you thinking about it. We handle it; you run your business.",
      bullets: ["Customers keep seeing you, every week", "Posts about what you really sell, in your voice", "Nothing goes out without your OK"],
      placeholder: "instagram.com/yourbusiness",
      starter: "A social kickoff: your voice and what to post, worked out from your business; a month of posts ready for your OK; your profiles set up right.",
      gets: [
        "A plan for the week, made for your business.",
        "Posts with your own photos, out at the right times.",
        "Replies to comments and messages, ready for your OK.",
        "A short look at what brought people in."
      ],
      faq: [
        ["Which networks?", `Today: ${and(nets)}. Replies to comments and messages: ${and(inbox)}. Instagram, Facebook and TikTok: soon.`],
        ["Does anything go out without me?", "No. Every post and every reply waits for your OK."],
        AFTER
      ]
    },
    {
      path: "/for/seo",
      name: "Found on Google and in AI answers",
      short: "Customers find you when they search or ask",
      ic: "chart",
      colors: ["#a8c7fa", "#1a56b8", "#08183a"],
      title: "SEO and AEO for local businesses: found on Google and in AI answers, done for you | OpenPolsia",
      description: "Rank on Google and be the clearest answer when people ask ChatGPT, Claude, Gemini or Perplexity who to call. It starts with an audit and a 90-day plan.",
      h1: "Found on Google and in AI answers.",
      lead: "People search Google, and more and more ask ChatGPT, Claude, Gemini or Perplexity who to call. We make you the clearest answer in both.",
      bullets: ["Higher on Google for what you sell", "The clearest answer when people ask AI tools", "Every month you see where you stand"],
      placeholder: "yourbusiness.com",
      starter: "The audit: the questions your customers ask, tested in ChatGPT, Claude, Gemini, Perplexity and Google; what holds your website back; a plan for the next 90 days.",
      start: {
        h2: "It starts with an audit",
        items: [
          "We ask ChatGPT, Claude, Gemini and Perplexity the questions your customers ask, like “best bakery in Haarlem”, and see who gets named.",
          "We find what holds your website back on Google.",
          "You get a plan for the next 90 days."
        ]
      },
      gets: [
        "The pages and fixes from the plan, live on your website: clear answers, FAQ and comparison pages, the details Google reads behind the scenes, and speed.",
        "Your name, address and hours right on the listings and directories that matter.",
        soon("Your Google Business Profile kept fresh, and every review answered."),
        "Wrong facts about you in AI answers traced to their source and fixed.",
        "Your customers' questions asked again every month, so you see where you stand."
      ],
      note: "No one can promise an AI will name you. We make you the clearest answer. No paid backlinks.",
      faq: [
        ["What is AEO?", "Answer engine optimization: being the answer when people ask an AI tool like ChatGPT, Claude, Gemini or Perplexity instead of searching Google."],
        ["Can you promise an AI will name us?", "No one can. We make you the clearest answer, and show you every month where you stand."],
        ["Do you buy backlinks?", "No. No paid links, ever."],
        ["What does “Soon” mean?", "The Google Business Profile part is ready on our side and waits for Google's go-ahead. We'll tell you when it's on."],
        AFTER
      ]
    },
    {
      path: "/for/website",
      name: "A website that sells",
      short: "Customers book and pay",
      ic: "site",
      colors: ["#9ad3b4", "#2f5d46", "#0b1711"],
      title: "A website that sells: bookings and payments, done for you | OpenPolsia",
      description: "We build your website on your own domain, with online booking, payments, sign-ups and a professional email address. Want a change? Just say it.",
      h1: "A website that sells.",
      lead: "Customers find you, book and pay, even after closing time. We build it and keep it up to date.",
      bullets: ["Customers book and pay online", "Looks professional, on your own domain", "Changes when you ask, in plain words"],
      placeholder: "yourbusiness.com",
      starter: "Your website built and live on your own domain, with booking and payments if you need them.",
      gets: [
        "Online booking: customers pick a time, and pay ahead if you like.",
        "A sign-up form, so you can tell customers about offers.",
        "A professional email address, like hello@yourbakery.com.",
        "Want a change? Just say it: “Add our Christmas hours.”"
      ],
      faq: [
        ["Can I keep my domain?", "Yes. We connect the one you have, or get you a new one."],
        ["Can I change it myself?", "Yes. Say what you want changed, in plain words. You see it before it goes live."],
        AFTER
      ]
    }
  ];
}

/** A door's page; others: the "Also included" cards (none: no row) */
function doorPage(d: Door, others: Door[], plans: Plans, footer: FooterLinks): string {
  const body = `
${hero({
  colors: d.colors,
  chip: `<span class="tile">${icon(d.ic)}</span><span>${d.chip ?? "For local businesses"}</span><span class="plus">·</span><span class="us">${MARK}OpenPolsia</span>`,
  h1: d.h1,
  lead: d.lead,
  bullets: d.bullets,
  ctas: joinForm(d.placeholder),
  hint: d.hint ?? "Paste your website or social page to join the waiting list.",
  visual: ""
})}
${d.start ? section({ h2: d.start.h2, body: `<ol class="dr-how">${d.start.items.map((x) => `<li>${x}</li>`).join("")}</ol>` }) : ""}
${section({ h2: "What we handle", body: `<ul class="dr-list">${d.gets.map((x) => `<li>${icon("check")}<span>${x}</span></li>`).join("")}</ul>${d.note ? `<p class="dr-note">${d.note}</p>` : ""}` })}
${section({ h2: "How we work", body: `<ol class="dr-how">${(d.how ?? HOW).map((h) => `<li>${h}</li>`).join("")}</ol><p class="dr-note dr-keep">${KEEP_LINE}</p>` })}
${
  others.length
    ? section({
        h2: "Also included",
        body: `<div class="dr-also">${others.map((o) => `<a href="${o.path}"><span class="cap-ic">${icon(o.ic)}</span><span><b>${o.name}</b><small>${o.short}</small></span>${icon("arrow")}</a>`).join("")}</div>`
      })
    : ""
}
${section({ h2: "Questions", body: faqBlock(d.faq) })}
<div class="wrap">${pricingBlock(plans, d.starter)}</div>`;
  return page({ path: d.path, title: d.title, description: d.description, body, footer, css: CSS, ld: [appLd(d.path, d.description), faqLd(d.faq)] });
}

/** Path → page. inbox: the networks whose comments and DMs get replies */
export function doorPages(footer: FooterLinks, inbox: string[]): Record<string, string> {
  const all = doors(inbox);
  return Object.fromEntries(all.map((d) => [d.path, doorPage(d, all.filter((o) => o !== d), MARKETING_PLANS, footer)]));
}

/** /for/hiring: for businesses that need to hire (not recruiters). We find
 *  and approach people for their open role, in their name; one monthly
 *  price by the number of open roles, no fee per hire. */
const HIRING: Door = {
  path: "/for/hiring",
  name: "Hiring",
  short: "People for your open role",
  ic: "user",
  colors: ["#d7c4f7", "#5b3fa0", "#160d2a"],
  title: "Hire without the agency fee: the right people found and approached for you | OpenPolsia",
  description: "We find and approach the right people for your open role, in your name, and hand you the ones who want to talk. One monthly price, no fee per hire.",
  h1: "Hire without the agency fee.",
  lead: "We find and approach the right people for your open role, in your name, and hand you the ones who want to talk. You pay per month, not a percentage of a salary.",
  bullets: ["The right people for your role, found for you", "Approached personally, in your name", "The ones who want to talk, straight in your calendar"],
  placeholder: "yourcompany.com",
  starter: "A role kickoff: the role and your team worked out, the search set up, and the first people approached, in your name.",
  chip: "For businesses that hire",
  hint: "Paste your company's website to join the waiting list.",
  gets: [
    "We get to know the role and your team: what a CV doesn't show.",
    "We find the right people, also those who aren't looking.",
    "Personal messages by email and LinkedIn, in your name.",
    "The ones who want to talk go straight to your calendar."
  ],
  how: ["A call to understand the role and your team.", "We start the week after, faster and more affordable because we use AI.", "A short update every week. Cancel monthly."],
  faq: [
    ["Do you charge per hire?", "No. One monthly price, no fee per hire."],
    ["How fast does it go?", "We start the week after our call. How long a role takes depends on the role; we'll tell you honestly on the call."],
    ["Which roles?", "Most roles. If we're not the right fit for yours, we'll say so on the call."]
  ]
};

const HIRING_PLANS: Plans = {
  sub: "We find the people. You choose who to hire.",
  tiers: [
    ["Start", "One open role.", "A call every month."],
    ["Growth", "Up to 3 open roles at once.", "A call every two weeks."],
    ["Team", "4 or more open roles at once.", "Price on request."]
  ],
  small: "Prices excl. VAT. Cancel monthly. No fee per hire.",
  diy: false
};

export const hiringPage = (footer: FooterLinks): string => doorPage(HIRING, [], HIRING_PLANS, footer);

/** /for/smb's cards: what each page gets the owner */
const SMB_CARDS: [path: string, ic: string, name: string, what: string][] = [
  ["/for/social-media", "social", "Social media", "Your business shows up every week, without you thinking about it."],
  ["/for/seo", "chart", "Found on Google and in AI answers", "Customers find you when they search Google or ask an AI tool who to call."],
  ["/for/website", "site", "A website", "Customers book and pay online, even after closing time."],
  ["/for/hiring", "user", "Hiring", "The right people for your open role, found and approached for you. No fee per hire."]
];

/** /for/smb: for local businesses, what they'd rather not do themselves */
export function smbPage(footer: FooterLinks): string {
  const description = "For local businesses: your socials every week, found on Google and in AI answers, a website that sells, and hiring without the agency fee. We handle it; you run your business.";
  const body = `
${hero({
  colors: ["#9ad3b4", "#2f5d46", "#0b1711"],
  chip: `<span class="tile">${icon("user")}</span><span>For local businesses</span><span class="plus">·</span><span class="us">${MARK}OpenPolsia</span>`,
  h1: "What do you want off your plate?",
  lead: "Pick what you'd rather not do yourself. We handle it; you run your business.",
  bullets: [],
  ctas: `<a class="btn btn-w" href="#join">Join the waiting list${icon("arrow")}</a>`,
  visual: ""
})}
${section({
  h2: "Pick one, or all four",
  body: `<div class="sm-cards">${SMB_CARDS.map(([path, ic, name, what]) => `<a class="sm-card" href="${path}"><span class="cap-ic">${icon(ic)}</span><h3>${name}</h3><p>${what}</p><span class="sm-more">See how${icon("arrow")}</span></a>`).join("")}</div>`
})}
${section({
  id: "join",
  h2: "Tell us about your business",
  sub: "Paste your website or social page to join the waiting list. We take on businesses one by one.",
  body: `<div class="sm-join">${joinForm("yourbusiness.com")}</div>`
})}`;
  return page({ path: "/for/smb", title: "For local businesses: what do you want off your plate? | OpenPolsia", description, body, footer, css: CSS + SMB_CSS, ld: [appLd("/for/smb", description)] });
}

const SMB_CSS = `
.hero .ticks:empty{display:none}
.sm-cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;margin-top:22px;max-width:900px}
.sm-card{display:flex;flex-direction:column;gap:10px;padding:20px;border:1px solid var(--rule);border-radius:16px;background:var(--card);color:var(--ink);text-decoration:none}
.sm-card h3{font-size:20px}
.sm-card p{color:var(--muted);line-height:1.45;flex:1}
.sm-more{display:inline-flex;align-items:center;gap:6px;color:var(--forest);font-weight:600;font-family:var(--sans)}
.sm-more .ico{width:16px;height:16px}
.sm-join{margin-top:20px}
.sm-join .join input{border-color:var(--rule)}
.sm-join .cta{background:var(--ink);color:var(--paper)}
@media (max-width:680px){.sm-cards{grid-template-columns:1fr}}
`;

/** The waiting-list form's look (joinForm), on a coloured hero */
export const JOIN_CSS = `
.join{display:flex;gap:8px;max-width:560px;font-family:var(--sans)}
.join input{flex:1;min-width:0;font:inherit;font-size:17px;color:#14130f;background:#fff;border:1px solid transparent;border-radius:999px;padding:15px 22px;outline:none}
.join input::placeholder{color:#6b6a62}
.join input:focus{box-shadow:0 0 0 3px rgba(255,255,255,.4)}
.cta{flex:none;display:inline-flex;align-items:center;gap:6px;font:700 16px var(--sans);letter-spacing:.5px;color:#fff;background:#14130f;border:0;border-radius:999px;padding:0 24px;cursor:pointer;white-space:nowrap}
.cta svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}
.cta:focus-visible{outline:3px solid #fff;outline-offset:3px}
.hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
@media (max-width:420px){.join input{padding:14px 18px;font-size:16px}.cta{padding:0 18px}}
`;

const CSS =
  JOIN_CSS +
  `
.pricing{padding:56px 0 64px;font-family:var(--sans)}
.pricing h2{font-family:var(--serif);font-size:clamp(28px,3.4vw,40px);letter-spacing:-.5px}
.pr-sub{color:var(--muted);font-size:18px;margin-top:8px}
.pr-starter{display:flex;align-items:center;justify-content:space-between;gap:18px;margin-top:24px;padding:20px;border:1px solid var(--forest);border-radius:16px;background:var(--card)}
.pr-starter h3{font-size:18px}
.pr-starter h3 b{font-family:var(--serif);font-size:26px}
.pr-starter p{line-height:1.45;margin-top:8px}
.pr-starter .pr-cta{flex:none}
.pr-tiers{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;margin-top:14px}
.pr-tier{display:flex;flex-direction:column;gap:10px;background:var(--card);border:1px solid var(--rule);border-radius:16px;padding:20px}
.pr-tier h3{font-size:18px}
.pr-price{color:var(--muted)}
.pr-price b{font-family:var(--serif);font-size:30px;color:var(--ink)}
.pr-tier p{line-height:1.45}
.pr-call{color:var(--muted);font-size:15px;flex:1}
.pr-cta{align-self:flex-start;font-weight:700;color:var(--ink);border:1px solid var(--ink);border-radius:999px;padding:10px 18px;text-decoration:none}
.pr-small{color:var(--muted);font-size:13px;margin-top:16px}
.pr-diy{margin-top:8px;font-size:15px}
.pr-diy a{color:var(--forest)}
@media (max-width:760px){.pr-tiers{grid-template-columns:1fr}.pr-starter{flex-direction:column;align-items:flex-start}}
.soon{display:inline-block;vertical-align:2px;margin-left:6px;font:700 11px var(--sans);letter-spacing:.4px;text-transform:uppercase;padding:2px 7px;border-radius:999px;background:var(--leaf);color:var(--forest)}
.hero .soon{background:rgba(255,255,255,.2);color:#fff}
.dr-list{list-style:none;margin-top:20px;display:grid;gap:12px;max-width:40em}
.dr-list li{display:flex;gap:12px;align-items:flex-start;font-size:17px;line-height:1.45}
.dr-list .ico{width:22px;height:22px;padding:3px;border-radius:50%;background:var(--leaf);color:var(--forest);stroke-width:3;margin-top:1px}
.dr-note{margin-top:18px;color:var(--muted);font-size:15px;max-width:40em}
.dr-how{margin:20px 0 0 1.3em;display:grid;gap:10px;font-size:17px;line-height:1.45;max-width:40em}
.dr-also{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:20px;max-width:760px}
.dr-also a{display:flex;align-items:center;gap:12px;padding:14px 16px;border:1px solid var(--rule);border-radius:14px;background:var(--card);text-decoration:none;color:var(--ink)}
.dr-also a>span:nth-child(2){flex:1;display:grid;gap:2px}
.dr-also small{color:var(--muted);font-size:14px}
.dr-also a>.ico{width:18px;height:18px;color:var(--forest)}
@media (max-width:680px){.dr-also{grid-template-columns:1fr}}
`;
