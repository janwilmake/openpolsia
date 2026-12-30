// /can-grok-build-a-website: the Grok side of /can-claude-build-a-website
// (claude-website.ts) and /can-chatgpt-build-a-website (chatgpt-website.ts).
// Grok builds and hosts a site by itself, also on your own domain: the page
// says that first.
//
// Grok's side, read 27 Dec 2026, from xAI's own pages only:
//   grok.com/news/grok-build-for-everyone (every plan, web and mobile; a
//     grok.me address or your own domain; who can open it; Secrets for keys;
//     export to GitHub; nothing on payments or on which plan gets a domain),
//   grok.com/pricing ("Code & app hosting" is listed from Premium, $30 a
//     month, while the announcement says every plan: the page says both),
//   grok.com/help/account-and-billing/pricing (plans and prices; Free has
//     limited usage),
//   docs.grok.com/grok-bot/apps (apps a Grok Bot makes: built by Cloud
//     Agents, on Grok Build's hosting; paid plans with those, a Postgres
//     database; nothing on domains or payments).
// The company is SpaceXSI now (spacexsi.com/legal/terms-of-service, and
// spacexsi.com/company for its xAI years); the intro and the last
// line say so, the rest says xAI.
// What a page doesn't mention is written as "doesn't mention", not as "no".
// Read them again before changing a row. Our side: capabilities.ts,
// clients.ts (/grok, /grok-bot) and the price markers (price-pages.ts).
//
// Written naming OpenPolsia (brandText renames it on firmkit.ai).
import { AI_WEBSITE_CSS } from "./claude-website";
import { appLd, faqBlock, faqLd, page } from "./site-kit";

const PATH = "/can-grok-build-a-website";
/** The day xAI's pages were read, as the page says it */
export const GROK_WEBSITE_CHECKED = "27 December 2026";

const BUILD = "https://grok.com/news/grok-build-for-everyone";
const PRICING = "https://grok.com/pricing";
const PLANS = "https://grok.com/help/account-and-billing/pricing";
const BOT_APPS = "https://docs.grok.com/grok-bot/apps";
const out = (href: string, text: string) => `<a href="${href}" target="_blank" rel="noopener">${text}</a>`;

const GET_STARTED = `<a class="btn btn-ink" href="/start">Get started</a>`;

/** [what, Grok Build, Grok and your own accounts, Grok and OpenPolsia] */
const ROWS: [string, string, string, string][] = [
  ["Which plan", "Every plan, says xAI. Free has limited usage", "Any: Grok writes the code, you put it online", "Any plan that lets you add a custom connector. xAI doesn't say whether Free does"],
  ["What you get", "A website or app, hosted by xAI", "Anything your host can run", "A website and small apps with a database"],
  ["Your own domain", "Yes, one you already own. Without one: a grok.me address", "Yes: you connect it at your host", "Yes: free for your website; SSL included"],
  ["Payments", "xAI's announcement doesn't mention them. It has a place to keep keys of other services", "Yes: with your own Stripe account", "Yes, with a saved card and auto-recharge or a monthly top-up: a Stripe account in your name, set up from the chat; you approve every live change"],
  ["Email on your domain", "Not mentioned", "A separate service", "Yes, with a saved card and auto-recharge or a monthly top-up; Grok drafts the replies"],
  ["Use another AI later", "You can push the whole project to GitHub", "Yes: it's your code, at your host", "Yes: Claude, ChatGPT, Grok and others work on the same company"],
  ["Cost next to your Grok plan", "The announcement names no separate price for hosting. xAI's pricing page lists app hosting from Premium, $30 a month, so check what your plan includes", "The host, the domain and Stripe's fees", "Free to start; usage above {{FREE_ALLOWANCE_USD}} a month at cost + 10%. On sales: {{FEE_SALES}}"],
  ["Pick it if", "You want a site or a small app online today", "You like to choose each service, or you sell a lot", "You want site, email and payments in one place, or don't want to depend on one AI"]
];

const STEPS: [string, string][] = [
  ["Ask for the site", "In Grok Build, on the web or in the app: “Build a website for my printable planners, with a page per planner.”"],
  ["Choose who can open it", "Only you, anyone with the link, or the whole internet. Look at this before you publish: a site for customers needs the last one."],
  ["Publish it", "It gets its own address on grok.me. Or point a domain you own at it."],
  ["Keep a copy", "Push the project to GitHub, so you can go on somewhere else."]
];

const FAQ: [string, string][] = [
  ["Can Grok build a website for free?", `You can try: xAI says Grok Build is on every plan, with limited usage on Free. Whether Free can also put the site online isn't clear: the ${out(PRICING, "pricing page")} lists app hosting from Premium, $30 a month. Check that before you start. See also ${out(PLANS, "xAI's plans")}.`],
  ["Can I use my own domain with Grok?", "Yes: xAI says you can point a domain you own at your app. Its announcement doesn't say whether that works on every plan, so check it before you buy a domain for it."],
  ["Can I sell on a site made with Grok?", "xAI's announcement doesn't mention a checkout. You can ask Grok to connect your own Stripe account; keep the key in the app's Secrets, never in the code. We haven't tried that ourselves. With OpenPolsia, Stripe is set up from the chat; taking real payments needs a saved card with us, with auto-recharge or a monthly top-up."],
  ["Is an app from Grok Bot the same?", `Not quite. ${out(BOT_APPS, "Grok Bot's apps")} also run on Grok Build's hosting, but a cloud agent makes them. They need a paid plan with Cloud Agents, and can have a database. xAI's page about them doesn't mention your own domain or payments.`],
  ["When is OpenPolsia the wrong choice?", "When you only need a site or a small app: use Grok Build. Also when you sell a lot and only want to pay Stripe's fees, or want a ready-made system for a large shop."],
  ["How do I use OpenPolsia in Grok?", 'As a custom connector, about a minute, no code. See <a href="/grok">the Grok guide</a>, or <a href="/grok-bot">the one for Grok Bot</a>.'],
  ["And Claude or ChatGPT?", 'See the same question for <a href="/can-claude-build-a-website">Claude</a> and for <a href="/can-chatgpt-build-a-website">ChatGPT</a>.']
];

export function grokWebsitePage(): string {
  const description = "Yes: Grok Build makes and hosts your site, also on a domain you own. Payments and email are a separate job. Three ways side by side, with costs.";
  const body = `
  <section class="cw-top"><div class="wrap">
    <h1>Can Grok build my website, put it on my domain and take payments?</h1>
    <p class="sec-sub">The first two, yes. Grok Build makes the site, hosts it, and lets you point a domain you own at it. The announcement from its maker, SpaceXSI (formerly xAI), doesn't mention payments or email on your domain: for those you connect other services, or add one connector to Grok.</p>
  </div></section>
  <section class="sec cw"><div class="wrap">
    <h2>Three ways to do it</h2>
    <div class="tbl"><div class="tbl-scroll"><table><tr><th></th><th>Grok Build</th><th>Grok + your own host and Stripe</th><th>Grok + OpenPolsia</th></tr>${ROWS.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</table></div></div>
    <p class="legal">OpenPolsia is ours. What Grok does: from xAI's pages on ${out(BUILD, "Grok Build")}, ${out(PRICING, "its prices")}, ${out(PLANS, "its plans")} and ${out(BOT_APPS, "Grok Bot's apps")}, read ${GROK_WEBSITE_CHECKED}. We haven't built a shop with Grok Build ourselves.</p>
  </div></section>
  <section class="sec"><div class="wrap">
    <h2>With Grok Build, step by step</h2>
    <ol class="cw-steps">${STEPS.map(([h, p]) => `<li><b>${h}</b><p>${p}</p></li>`).join("")}</ol>
  </div></section>
  <section class="sec"><div class="wrap">
    <h2>When OpenPolsia fits better</h2>
    <div class="prose"><ul>
      <li><b>You want to sell.</b> Your Stripe account is set up from the chat, and every live payment change waits for your yes.</li>
      <li><b>You want more than a site.</b> Email on your own domain, files and visitor numbers are in the same place.</li>
      <li><b>You don't want to depend on one AI.</b> Grok, Claude, ChatGPT and others can work on the same company, and you can clone the code.</li>
    </ul></div>
    <div class="ctas" style="margin-top:22px">${GET_STARTED}</div>
  </div></section>
  <section class="sec"><div class="wrap"><h2>Questions</h2>${faqBlock(FAQ)}<p class="note">More: <a href="/website">websites</a>, <a href="/domains">domains</a>, <a href="/payments">payments</a>, <a href="/pricing">pricing</a>.</p></div></section>
  <section class="band"><div class="wrap"><div><h2>Try it in your Grok</h2><p>Free to start, no card.</p></div><div class="ctas">${GET_STARTED}</div></div></section>
  <div class="wrap"><p class="legal">Grok is a product of SpaceXSI, formerly xAI. OpenPolsia is not affiliated with or endorsed by SpaceXSI.</p></div>`;
  return page({
    path: PATH,
    title: "Can Grok build my website and take payments? | OpenPolsia",
    description,
    body,
    css: AI_WEBSITE_CSS,
    ld: [appLd(PATH, description), faqLd(FAQ)]
  });
}
