// The three doors: one page per job a local business comes to us for
// (/for/social-media, /for/google, /for/website), written like an agency's
// page: what the owner gets, not how it works. Each sells one job, then
// "Also included" links the other two, then the plans (pricingBlock, only
// here: the home page shows no prices). The CTA is the home page's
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
 *  waitlist.ts) */
function joinForm(placeholder: string): string {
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
 *  Pro is "from", on request */
export const PLANS = { start: 400, growth: 800, proFrom: 1500 } as const;
const eur = (n: number) => `€${n.toLocaleString("en-US")}`;

/** The plans: "Get started" to the page's form (#w-url), "Talk to us" to
 *  /call (Jan's booking page), the small print and the do-it-yourself line */
function pricingBlock(): string {
  const join = `<a class="pr-cta" href="#w-url">Get started</a>`;
  const tier = (name: string, price: string, what: string, call: string, cta: string) =>
    `<div class="pr-tier"><h3>${name}</h3><p class="pr-price"><b>${price}</b> a month</p><p>${what}</p><p class="pr-call">${call}</p>${cta}</div>`;
  return `<section class="pricing" id="pricing">
    <h2>Prices</h2>
    <p class="pr-sub">We handle your marketing. You run your business.</p>
    <div class="pr-tiers">${[
      tier("Start", eur(PLANS.start), "One area handled for you: your socials, Google or your website.", "A call every month.", join),
      tier("Growth", eur(PLANS.growth), "More of your marketing handled, plus ads that bring in customers.", "A call every two weeks.", join),
      tier("Pro", `from ${eur(PLANS.proFrom)}`, "For bigger businesses: more locations, bigger ad budgets, more of everything.", "Price on request.", `<a class="pr-cta" href="/call">Talk to us</a>`)
    ].join("")}</div>
    <p class="pr-small">Prices excl. VAT. Cancel monthly. Ad budget not included.</p>
    <p class="pr-diy">Prefer to do it yourself with your own AI? <a href="/start">Free to start, pay only for usage.</a></p>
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
  faq: [string, string][];
}

const HOW: string[] = [
  "Paste your website or social page.",
  "We get to know your business on a call.",
  "We do the work, faster and more affordable because we use AI. You approve from your phone."
];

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
      path: "/for/google",
      name: "Found on Google",
      short: "People nearby find you",
      ic: "chart",
      colors: ["#a8c7fa", "#1a56b8", "#08183a"],
      title: "Get found on Google: local search for your business, done for you | OpenPolsia",
      description: "We make it easy for people nearby to find you on Google: a website Google understands, and soon a Google listing that stays fresh and every review answered.",
      h1: "Found on Google.",
      lead: "We make it easy for people nearby to find you, so you can get on with your business.",
      bullets: ["A website Google understands, fast on a phone", soon("A Google listing that stays fresh"), soon("Every customer who leaves a review hears back")],
      placeholder: "yourbusiness.com",
      gets: [
        "Your website set up the way Google likes it: fast, clear, every page found.",
        soon("Something new on your Google listing every week."),
        soon("Every review answered in your voice, after your OK.")
      ],
      faq: [
        ["Do I need a Google Business Profile?", "For your listing and reviews, yes: a verified one. You make it at business.google.com or in Google's app."],
        ["What does “Soon” mean?", "It's ready on our side and waits for Google's go-ahead. We'll tell you when it's on."],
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

function doorPage(d: Door, all: Door[], footer: FooterLinks): string {
  const others = all.filter((o) => o !== d);
  const body = `
${hero({
  colors: d.colors,
  chip: `<span class="tile">${icon(d.ic)}</span><span>For local businesses</span><span class="plus">·</span><span class="us">${MARK}OpenPolsia</span>`,
  h1: d.h1,
  lead: d.lead,
  bullets: d.bullets,
  ctas: joinForm(d.placeholder),
  hint: "Paste your website or social page to join the waiting list.",
  visual: ""
})}
${section({ h2: "What we handle", body: `<ul class="dr-list">${d.gets.map((x) => `<li>${icon("check")}<span>${x}</span></li>`).join("")}</ul>` })}
${section({ h2: "How we work", body: `<ol class="dr-how">${HOW.map((h) => `<li>${h}</li>`).join("")}</ol>` })}
${section({
  h2: "Also included",
  body: `<div class="dr-also">${others.map((o) => `<a href="${o.path}"><span class="cap-ic">${icon(o.ic)}</span><span><b>${o.name}</b><small>${o.short}</small></span>${icon("arrow")}</a>`).join("")}</div>`
})}
${section({ h2: "Questions", body: faqBlock(d.faq) })}
<div class="wrap">${pricingBlock()}</div>`;
  return page({ path: d.path, title: d.title, description: d.description, body, footer, css: CSS, ld: [appLd(d.path, d.description), faqLd(d.faq)] });
}

/** Path → page. inbox: the networks whose comments and DMs get replies */
export function doorPages(footer: FooterLinks, inbox: string[]): Record<string, string> {
  const all = doors(inbox);
  return Object.fromEntries(all.map((d) => [d.path, doorPage(d, all, footer)]));
}

const CSS = `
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
.pricing{padding:56px 0 64px;font-family:var(--sans)}
.pricing h2{font-family:var(--serif);font-size:clamp(28px,3.4vw,40px);letter-spacing:-.5px}
.pr-sub{color:var(--muted);font-size:18px;margin-top:8px}
.pr-tiers{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;margin-top:24px}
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
@media (max-width:760px){.pr-tiers{grid-template-columns:1fr}}
.soon{display:inline-block;vertical-align:2px;margin-left:6px;font:700 11px var(--sans);letter-spacing:.4px;text-transform:uppercase;padding:2px 7px;border-radius:999px;background:var(--leaf);color:var(--forest)}
.hero .soon{background:rgba(255,255,255,.2);color:#fff}
.dr-list{list-style:none;margin-top:20px;display:grid;gap:12px;max-width:40em}
.dr-list li{display:flex;gap:12px;align-items:flex-start;font-size:17px;line-height:1.45}
.dr-list .ico{width:22px;height:22px;padding:3px;border-radius:50%;background:var(--leaf);color:var(--forest);stroke-width:3;margin-top:1px}
.dr-how{margin:20px 0 0 1.3em;display:grid;gap:10px;font-size:17px;line-height:1.45;max-width:40em}
.dr-also{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:20px;max-width:760px}
.dr-also a{display:flex;align-items:center;gap:12px;padding:14px 16px;border:1px solid var(--rule);border-radius:14px;background:var(--card);text-decoration:none;color:var(--ink)}
.dr-also a>span:nth-child(2){flex:1;display:grid;gap:2px}
.dr-also small{color:var(--muted);font-size:14px}
.dr-also a>.ico{width:18px;height:18px;color:var(--forest)}
@media (max-width:680px){.dr-also{grid-template-columns:1fr}}
`;
