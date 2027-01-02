// /alternatives and /alternatives/<x>: OpenPolsia as an alternative to
// Polsia, NanoCorp, Foundable, Cofounder, Lovable and Base44, for people who
// search their names. Comparison
// only: their names as words (nominative use), no logo, nothing that looks
// like their site; only facts from their own public pages, with the day we
// read them on the page. A fact we couldn't find there is left out.
//
// Our side: the code and the other pages (compare.ts, capabilities.ts,
// public/pricing.html; the {{...}} markers are filled by price-pages.ts),
// 14 Dec 2026. Ads are built, not yet open to every company: "opening soon".
//
// Their side, read 14 Dec 2026:
//   Polsia: polsia.com (home page text and its meta description),
//     polsia.com/terms (version 2026-09-17: 1.C subdomains, 1.D and 3.F ads,
//     1.E outbound email, 1.H infrastructure and scheduled operations,
//     3 subscriptions, 4.C-D the 3% fee, 31-day settlement, Stripe Connect
//     Express, 5.B license of inputs), polsia.com/llms.txt (agents on
//     Claude Agent SDK, daily cycles; Gmail and Instagram connections; Fal.ai
//     media generation). Terms 1.D: AI-made video and image ad creatives.
//   Polsia again, 20 Dec 2026, after its launch of 15 Dec: polsia.com (the
//     home page: "Just say yes.", access by phone number, the company builder
//     under "Legacy Sign In"), polsia.com/login (still has a sign-up link),
//     polsia.com/terms (still version 2026-09-17: 12, 30 days to export after
//     an account ends; 1.H, Render and Neon; 4.C), and its founder's post of
//     17 Dec (x.com/Bencera/status/2133646163219812691: "I killed Polsia",
//     the new one is free in beta, invite-only, iOS through TestFlight; $20 a
//     month since June; most work moved to open-source models, so "on
//     Claude's Agent SDK" went).
//   Polsia again, 26 Dec 2026, all but the founder's post (X refused us, so
//     the page gives its date): polsia.com, polsia.com/login, polsia.com/terms
//     (still version 2026-09-17) and help.polsia.com (needs JavaScript):
//     /log-in-to-polsia, /cancel-and-manage-billing, /refund-policy,
//     /standard-pro-and-max-plans ($20, $50, $100 or $200; older subscribers
//     keep their plan), /your-free-trial (no trial; free accounts get starter
//     credits), /get-paid-payouts-and-fees, /check-your-company-inbox,
//     /answer-your-customer-emails, /send-cold-outreach-emails,
//     /how-to-run-google-search-ads (part of "the new Polsia (V4)"), the
//     social and domain pages.
//   Polsia's prices alone, 28 Dec 2026 (POLSIA_COST): help.polsia.com
//     /standard-pro-and-max-plans, /your-free-trial and
//     /cancel-and-manage-billing, and polsia.com/terms (3.F, 4.C). polsia.com
//     itself offers only "Request access" by phone number and "Legacy Sign
//     In": whether new people can still start on the company builder isn't
//     said, so the free credits are "Polsia's help pages say".
//     No statement found on how long the company builder stays:
//     the page says so, and repeats no rumours from competitors' blogs.
//   This page replaced /vs/polsia (GUIDE_REDIRECTS in guides.ts); of its
//   rows, only ours that are still true and missing here came along
//   (outreach from your own mailbox: research/polsia-comparison.md (Firmkit company files); no
//   generated media).
//     polsia.com/pricing doesn't exist; the pages above list no plan price.
//   Lovable: lovable.dev/pricing (plans in EUR as shown in the Netherlands:
//     Free €0, Pro €25 and Business €50 a month, yearly "2 months free";
//     its FAQ: 5 build credits a day up to 30 a month, 20 Cloud credits),
//     docs.lovable.dev: integrations/lovable-mcp-server (ChatGPT, Claude,
//     Cursor; all plans), features/cloud, features/custom-domain-buy (Pro
//     and up), features/custom-emails, features/payments (Stripe or Paddle,
//     Pro and up, "costs the same as setting up the provider directly";
//     Paddle 5.0% + 50¢), integrations/twilio (your own Twilio account),
//     features/growth-tools (Google, Facebook, Instagram ads from your own
//     ad accounts, no fee on spend; social posts are drafts you publish),
//     integrations/git-sync-overview.
//   Base44: base44.com/pricing (monthly: Free $0, Starter $20, Builder $50,
//     Pro $100, Elite $200; yearly $16/$40/$80/$160, "saves 20%"; Free: 25
//     message credits, up to 5 apps; domain from Starter, GitHub from
//     Builder; FAQ: third-party services bill you directly),
//     docs.base44.com: developers/backend/overview/mcp-server (Builder plan
//     or higher), Setting-up-your-app/Buying-a-domain-with-Wix (Starter and
//     up, free first-year voucher on yearly plans),
//     Setting-up-your-app/Buying-a-business-email (Google Workspace),
//     Setting-up-your-app/setting-up-wix-payments (Wix's service fees),
//     documentation/setting-up-your-app/setting-up-payments (your own
//     Stripe), Setting-up-your-app/setting-up-paypal,
//     promoting-your-app/google-ads-campaigns and meta-ads-campaigns (15%
//     service fee on spend), superagents/connecting-channels (a phone
//     number for its Superagent), Building-your-app/building-from-your-phone.
//   NanoCorp, Foundable and Cofounder, read 23 Dec 2026 (company builders
//     that founders came to us from):
//     NanoCorp: nanocorp.so/pricing (Founder $30/30 credits, Founder Pro
//       $120, Founder Max from $240, $1 a credit, 3 free messages, 3-day
//       trial with a card, 200 MCP calls on Founder, ads from Founder Pro,
//       inbox, social posts, prospect search, "3% fee on withdrawals"),
//       nanocorp.so/agents (Claude custom connector, mcp.nanocorp.so),
//       docs.nanocorp.so: withdrawals.md (Stripe Connect Express, 3% kept,
//       balance in USD), custom-domains.md (paid plans, buy or attach,
//       nanocorp.app), faq.md (1 to 4 runs a day, every run billed, works
//       until credits run out), github-access.md (private repo, CLI clone).
//     Foundable: foundable.com/pricing (Free $0 with ads, Basic $20, Pro
//       $50/$100, Max $200/$400/$800; posts from Basic; ads and phone from
//       Pro; ads fee 20% of the approved total; own domain on paid plans),
//       foundable.com/solutions/selling-online (a Whop account in your name,
//       no platform fee on sales), foundable.com/blog/foundable-mcp (8 Dec
//       2026: Claude, ChatGPT), docs.foundable.com/llms.txt (Ask first or On
//       his own, foundable.app address, GitHub sync, database download).
//     Cofounder (cofounder.co): cofounder.co/pricing (Scale $200 per company
//       a month; 10 inboxes then $2 each; up to 10 domains; managed TikTok
//       account plus 3 socials; Google Search, Meta, TikTok ads; credit
//       expires at renewal; own agents, web and iOS apps; Claude, ChatGPT,
//       Cursor, Codex), docs.cofounder.co: guide/payments (Cofounder Payments
//       by default, 1% of each payment on top, tax collected and filed),
//       ownership-access-continuity (resources under Cofounder's provider
//       organizations are platform-managed), advanced/mcp-configuration
//       (api.cofounder.co/mcp).
// Read them again before changing a row: prices change.
//
// Written naming OpenPolsia (brandText renames it on firmkit.ai; "Polsia"
// alone stays). Never write "Open Polsia" with a space for us here.

import { REPO_URL } from "../brand";
import { SITE, appLd, faqBlock, faqLd, page, type Faq } from "./site-kit";

/** The day their side was read, as the page says it */
export const ALTERNATIVES_CHECKED = "14 December 2026";
/** Polsia's side was read again after its launch of 15 December */
export const POLSIA_CHECKED = "26 December 2026";
/** Polsia's prices and fees alone (POLSIA_COST): the help pages it links and the terms */
export const POLSIA_COST_CHECKED = "28 December 2026";
/** NanoCorp, Foundable and Cofounder were read on */
export const COMPANY_BUILDERS_CHECKED = "23 December 2026";

const GET_STARTED = `<a class="btn btn-ink" href="/start">Get started</a>`;

/** What it costs here, in the table (markers: price-pages.ts) */
const OUR_PRICE = "Companies free. Usage above {{FREE_ALLOWANCE_USD}} a month at cost + 10%. On sales: {{FEE_SALES}}. Your AI's own plan is separate";
/** And in a FAQ answer (no tags: the JSON-LD strips them) */
const OUR_COST_FAQ: [string, string] = ["What does OpenPolsia cost?", "{{COST_LINE}} On sales: {{FEE_SALES}}. Domains at the registrar's price + 10%."];

/** Our side of every table */
const OURS = {
  build: "In your own AI: Claude, Grok Bot or another app that takes a connector (MCP), on your phone too. You ask, it builds and runs",
  hosting: "Website and apps at name.openpolsia.app or your domain: preview, rollback, a database per app",
  domain: "Buy one (the registrar's price + 10%) or bring yours; site, email and SSL set up",
  email: "A company inbox your AI reads and answers, email from your apps, a newsletter to sign-ups",
  payments: "A Stripe account in your name, per company or one for all you run alone; every live change waits for your click",
  phone: "A business number forwarded to your mobile, voicemail by email (Twilio's price + 10%)",
  ads: "Opening soon: Google, Meta, Microsoft, Snapchat from our ad accounts; spend + 10%; you approve each campaign",
  social: "From your own accounts (LinkedIn, X, Bluesky, Mastodon and more); each post waits for your OK",
  code: `The platform is open source, <a href="${REPO_URL}">AGPL-3.0</a>; your apps live in Git repos you can clone`
};

export interface Alternative {
  /** /alternatives/<slug> */
  slug: string;
  name: string;
  title: string;
  description: string;
  /** The one-line answer under the H1 */
  answer: string;
  /** A line more, only where it is needed (Polsia: where we come from) */
  note?: string;
  /** [what, theirs, ours] */
  rows: [string, string, string][];
  /** Who should choose them: where they are the better pick */
  choose: string[];
  faq: Faq[];
  /** The day their side was read, when it isn't ALTERNATIVES_CHECKED */
  checked?: string;
  /** Sections before the table (Polsia: what changed) and after "who should choose" (moving) */
  news?: { h2: string; body: string };
  /** What they cost, before the table, when people search for it (Polsia) */
  costs?: { h2: string; body: string };
  /** What OpenPolsia is, for the JSON-LD, when the description is mostly about them */
  about?: string;
  /** Before "moving" (Polsia: what to do with a bug nobody fixes) */
  stuck?: { h2: string; body: string };
  moving?: { h2: string; body: string };
}

const polsiaHelp = (page: string, text: string) => `<a href="https://help.polsia.com/${page}" target="_blank" rel="noopener">${text}</a>`;
const POLSIA_POST = "https://x.com/Bencera/status/2133646163219812691";
const POLSIA_TERMS = `<a href="https://polsia.com/terms" target="_blank" rel="noopener">terms</a>`;
/** What Polsia costs, once: the description, the cost section, the table and the FAQ use these */
const POLSIA_COST = { standard: "$20", pro: "$50", max: "$100 or $200", salesFee: "3%", adsFee: "20%" };
const POLSIA_FREE_START = polsiaHelp("your-free-trial", "free accounts get starter credits");
const POLSIA_BETA = `free during its beta, its founder <a href="${POLSIA_POST}" target="_blank" rel="noopener">wrote on 17 December</a>`;
const polsiaPlans = (text: string) => polsiaHelp("standard-pro-and-max-plans", text);

export const ALTERNATIVES: Alternative[] = [
  {
    slug: "polsia",
    name: "Polsia",
    title: "Polsia alternative: OpenPolsia. Polsia pricing next to ours",
    description: `We are not Polsia. Is Polsia free? Its help pages say free accounts get starter credits; plans from ${POLSIA_COST.standard} a month. Fees, how to cancel, OpenPolsia compared.`,
    about: "OpenPolsia does companies: your own AI builds and runs yours, the code is open, and companies are free.",
    answer: "Since 15 December, Polsia's home page offers a personal assistant, not a company builder. OpenPolsia still does companies: your own AI builds and runs yours, the code is open, and companies are free.",
    note: "OpenPolsia started as an open-source take on the same idea. We are not Polsia.",
    checked: POLSIA_CHECKED,
    news: {
      h2: "What changed at Polsia",
      body: `<ul>
        <li><b>The new Polsia is an assistant.</b> It suggests things to do, and does them when you say yes. Its founder <a href="${POLSIA_POST}" target="_blank" rel="noopener">wrote on 17 December</a> that it's free during the beta, by invitation, on iPhone. Polsia's help pages say it can also do company work, such as ${polsiaHelp("how-to-run-google-search-ads", "Google Search ads")}.</li>
        <li><b>The company builder is now “Legacy Sign In”,</b> at the bottom of <a href="https://polsia.com" target="_blank" rel="noopener">polsia.com</a>. In the same post, its founder wrote: “I killed Polsia.”</li>
        <li><b>Existing companies:</b> earlier subscribers ${polsiaHelp("standard-pro-and-max-plans", "keep their plan and price")}, says Polsia. We found no statement on how long the company builder stays. Its support is support@polsia.com.</li>
      </ul>`
    },
    costs: {
      h2: "Is Polsia free? What it costs",
      body: `<p>Polsia's help pages say free accounts get starter credits. After that, its company builder costs from ${POLSIA_COST.standard} a month. We are not Polsia: these are its prices, from its own pages, checked ${POLSIA_COST_CHECKED}.</p>
      <div class="tbl"><table><tr><th>Polsia</th><th>What it costs</th></tr>
        <tr><td>To start</td><td>Polsia says ${POLSIA_FREE_START}</td></tr>
        <tr><td>Standard</td><td>${polsiaPlans(`${POLSIA_COST.standard} a month`)}</td></tr>
        <tr><td>Pro</td><td>${polsiaPlans(`${POLSIA_COST.pro} a month`)}</td></tr>
        <tr><td>Max</td><td>${polsiaPlans(`${POLSIA_COST.max} a month`)}</td></tr>
        <tr><td>When your customers pay</td><td>${POLSIA_COST.salesFee} of each payment, plus Stripe's fees (its ${POLSIA_TERMS})</td></tr>
        <tr><td>When you advertise</td><td>${POLSIA_COST.adsFee} of the ad budget (its ${POLSIA_TERMS}). Check ${polsiaPlans("its plans page")} for which plan includes ads</td></tr>
        <tr><td>The new assistant</td><td>It's ${POLSIA_BETA}</td></tr>
        <tr><td>To cancel</td><td>In your Polsia account, not here: <a href="#cancel">how to cancel</a>, from ${polsiaHelp("cancel-and-manage-billing", "Polsia's help page")}</td></tr>
      </table></div>
      <p style="margin-top:20px"><b>What OpenPolsia costs:</b> ${OUR_PRICE}. See <a href="/pricing">our pricing</a>.</p>`
    },
    stuck: {
      h2: "Stuck on a bug in Polsia?",
      body: `<p>Download your code first, so you have a copy whatever happens.</p>
      <p>Then you can show it to your own AI, such as Claude or ChatGPT, and ask what is wrong. You don't need OpenPolsia for that.</p>
      <p>If you want to go on here: your AI builds on a preview, tests it, and puts it live when you say yes. You can go back to an earlier version. There are no credits per task: small apps are free, and usage above {{FREE_ALLOWANCE_USD}} a month is at cost + 10%. Your AI's own plan is separate and has its own limits.</p>
      <p>A plain website moves easily. An app with its own server and database has to be partly rewritten.</p>`
    },
    moving: {
      h2: "If your company is on Polsia",
      body: `<p>You don't have to leave today. These steps help whatever you choose:</p><ul>
        <li><b>Export your code and data now,</b> while your account works. Polsia's <a href="https://polsia.com/terms" target="_blank" rel="noopener">terms</a> say that you own them, and that you have 30 days to export after an account ends.</li>
        <li><b>Use your own domain,</b> so your customers don't depend on a polsia.app address.</li>
        <li><b>Check your balance.</b> Payments become available 31 days after the sale.</li>
      </ul>
      <p style="margin-top:20px"><b>What comes along to OpenPolsia</b></p><ul>
        <li><b>Easily:</b> a plain website, your texts and images, a domain you own.</li>
        <li><b>With work:</b> an app with its own server and a Postgres database. Your AI has to rewrite parts of it.</li>
        <li><b>Not by us:</b> subscriptions your customers pay through Polsia. Ask Polsia's support. New customers can pay through a Stripe account in your own name.</li>
      </ul>`
    },
    rows: [
      ["What it is", "A company builder: AI that plans, codes and markets your company. The new Polsia is a personal assistant", "A connector that lets your own AI start and run a company with you"],
      ["How you build", "Polsia's own agents work in daily cycles; ads and outreach run on a schedule you allow once", OURS.build],
      ["Website", "A site at yourcompany.polsia.app or your own domain; it can set up GitHub, Neon, Render and Expo under Polsia's accounts, unless you connect your own", OURS.hosting],
      ["Email", "A company address and inbox; it can answer customers and send a weekly newsletter", OURS.email],
      ["Outreach", "Finds leads or takes your list, and emails them for you on a schedule, by default from its shared sending domain", "Your AI finds prospects and writes each email; it goes from your own mailbox (your Google or Microsoft connection), not our servers"],
      ["Payments", "One-time and subscription payments into your own Stripe Express account; available for payout after 31 days", OURS.payments],
      ["Ads", `Meta ads from its shared ad account; Google Search ads in the new Polsia; ${POLSIA_COST.adsFee} fee on ad spend`, OURS.ads],
      ["Social posts", "Posts for you (X, Instagram, TikTok, Facebook, LinkedIn, YouTube, Pinterest)", OURS.social],
      ["Images and video", "Made with AI, ad creatives included", "Your own, from the chat or a link, posted with the post; none generated"],
      ["Your input", "Licensed to Polsia, also to train its AI models", "Yours; your AI provider's terms apply to your chats"],
      ["Code", "You own the code and data in the resources it creates", OURS.code],
      ["Price", `Company builder: some free credits, then from ${POLSIA_COST.standard} a month; ${POLSIA_COST.salesFee} of customer payments plus Stripe's fees; ${POLSIA_COST.adsFee} of the ad budget. The new assistant: free during the beta, said its founder on 17 December`, OUR_PRICE],
      ["Pick it if", "You want an assistant for your own day, or your company already runs well on the builder", "You want your own AI to do the work, code you can read, and free companies"]
    ],
    choose: [
      "You want an assistant that suggests what to do each day, and you can get an invitation.",
      "Your company runs well on the company builder, and you're fine with not knowing yet how long it stays.",
      "You want the AI to work every day without asking you first, or you don't want an AI app such as Claude."
    ],
    faq: [
      ["Is Polsia shutting down?", `We found no announcement that the company builder closes. Polsia launched a new product, a personal assistant, on 15 December 2026. The company builder is still there under “Legacy Sign In”. Checked ${POLSIA_CHECKED}.`],
      ["How do I log in to Polsia's company builder?", `Not here: we are not Polsia. Go to <a href="https://polsia.com" target="_blank" rel="noopener">polsia.com</a> and choose “Legacy Sign In” at the bottom. There is no password: you get a sign-in link by email, or you use Google. The link works once, for 24 hours. From ${polsiaHelp("log-in-to-polsia", "Polsia's help page")}, checked ${POLSIA_CHECKED}.`],
      ["How do I cancel my Polsia subscription?", `Only in your Polsia account: we are not Polsia. Open the menu at the top right of your Polsia dashboard and go to billing. Cancel there, or in Stripe if it sends you there, then confirm and check the end date. You keep access until the end of the period you paid for. Some older plans can't be restored once cancelled. Polsia gives no refunds, and pausing a company doesn't stop the billing. From ${polsiaHelp("cancel-and-manage-billing", "Polsia's help page")}, checked ${POLSIA_CHECKED}. Our tip: export your code and data first.`, "cancel"],
      ["Is Polsia free, and what does it cost?", `Polsia's help pages say ${POLSIA_FREE_START}. After that, ${polsiaPlans(`Standard is ${POLSIA_COST.standard} a month, Pro ${POLSIA_COST.pro} and Max ${POLSIA_COST.max}`)}. Some accounts are offered a reduced or free first month on Standard; it asks for a card and renews at the normal price. Polsia's ${POLSIA_TERMS} add a ${POLSIA_COST.salesFee} fee on customer payments (plus Stripe's fees) and ${POLSIA_COST.adsFee} on advertising. Checked ${POLSIA_COST_CHECKED}. The new assistant is ${POLSIA_BETA}.`],
      ["Can I move my Polsia company to OpenPolsia?", "A website, your files and a domain you own: yes, your AI does it with you. An app with its own server and database needs to be rewritten in part. Payments start again, in a Stripe account in your name."],
      ["Is OpenPolsia part of Polsia?", "No. OpenPolsia started as an open-source take on the same idea and is not affiliated with Polsia."],
      ["What's different?", "Your own AI does the work, in the app you already use. The code is open source (AGPL-3.0), companies are free, and every live payment change waits for your click."],
      OUR_COST_FAQ
    ]
  },
  {
    slug: "nanocorp",
    name: "NanoCorp",
    title: "NanoCorp alternative: OpenPolsia, open source, in your own AI",
    description: "NanoCorp vs OpenPolsia, side by side: who does the work, website, domain, payments, ads and pricing. OpenPolsia runs your company in the AI you already use.",
    answer: "NanoCorp's own agent runs your business on a schedule, paid in credits. With OpenPolsia, your own AI does the work, the code is open, and companies are free.",
    checked: COMPANY_BUILDERS_CHECKED,
    rows: [
      ["What it is", "AI agents that build and sell for you: you give a mission, its agent runs the business", "A connector that lets your own AI start and run a company with you"],
      ["How you build", "Its own web app and chat; also from Claude and other AI apps through its MCP server (200 changes a month on Founder), and a CLI", OURS.build],
      ["Who does the work", "Its agent, in 1 to 4 scheduled runs a day plus routines; each run and each chat message uses credits, until they run out", "Your own AI, when you ask it or on a routine you set; live payment changes wait for your click"],
      ["Website", "A nanocorp.app address; your own domain on paid plans, bought in NanoCorp or one you have", OURS.hosting],
      ["Email", "An inbox its agent reads", OURS.email],
      ["Payments", "Sales go to your NanoCorp balance, held in US dollars; you withdraw through Stripe Connect Express, and NanoCorp keeps 3% of each withdrawal", OURS.payments],
      ["Ads", "On Founder Pro and up", OURS.ads],
      ["Social posts", "Social posts and prospect search included", OURS.social],
      ["Code", "A private GitHub repository per business, cloned with its CLI", OURS.code],
      ["Price", "3 messages free, then a 3-day trial with a card. Founder $30 (30 credits), Founder Pro $120 (120 credits), Founder Max from $240 a month; more credits $1 each. 3% on withdrawals", OUR_PRICE],
      ["Pick it if", "You want an agent that works on its own every day, without an AI app of your own", "You want your own AI to do the work, code you can read, and free companies"]
    ],
    choose: [
      "You want its agent to keep working every day, on a schedule, without you asking.",
      "You don't use Claude, ChatGPT or another AI app, and don't want to.",
      "You want ads, prospect search and social posts from one monthly plan."
    ],
    faq: [
      ["How much does NanoCorp cost?", `The first 3 messages are free, then a 3-day trial of Founder with a card. Founder is $30 a month with 30 credits, Founder Pro $120 with 120 credits, Founder Max from $240; more credits cost $1 each. NanoCorp keeps 3% of every withdrawal. Checked ${COMPANY_BUILDERS_CHECKED}.`],
      ["Can I use NanoCorp from Claude?", "Yes. NanoCorp has an MCP server that Claude and other AI apps connect to; on Founder, 200 changes a month come from outside AI apps. Its own agent still does the scheduled work."],
      ["What's different?", "Your own AI does the work, in the app you already use. Payments go to a Stripe account in your own name, the code is open source (AGPL-3.0), and companies are free."],
      OUR_COST_FAQ
    ]
  },
  {
    slug: "foundable",
    name: "Foundable",
    title: "Foundable alternative: OpenPolsia, open source, in your own AI",
    description: "Foundable vs OpenPolsia, side by side: who does the work, website, email, payments, ads, phone and pricing. OpenPolsia runs your company in the AI you already use.",
    answer: "Foundable's AI employee, Ted, works in its own app. With OpenPolsia, your own AI does the work, the code is open, and companies are free.",
    checked: COMPANY_BUILDERS_CHECKED,
    rows: [
      ["What it is", "Ted, an AI employee that runs a small business: website, email, posts, ads, calls", "A connector that lets your own AI start and run a company with you"],
      ["How you build", "Foundable's app, also by text from your phone; from Claude or ChatGPT through its MCP server", OURS.build],
      ["Who does the work", "Ted, in shifts and on a schedule, from one weekly allowance. “Ask first” waits for your OK; “On his own” sends and posts without waiting", "Your own AI, when you ask it or on a routine you set; every post and live payment change waits for your OK"],
      ["Website", "A foundable.app address; your own domain on paid plans", OURS.hosting],
      ["Email", "Your own business inbox; email at your own address on paid plans", OURS.email],
      ["Payments", "A Whop account in your name; no Foundable fee on sales, Whop's processing fees apply", OURS.payments],
      ["Phone", "Ted answers your phone and makes calls, on Pro and up", OURS.phone],
      ["Ads", "Facebook and Instagram on Pro and up; Foundable's fee is 20% of the total you approve. Your own ad accounts: the network bills you", OURS.ads],
      ["Social posts", "Ted posts on your social media, from Basic", OURS.social],
      ["Code", "Sync your website's code with GitHub, download its database", OURS.code],
      ["Price", "Free with a small weekly allowance, may show ads. Basic $20, Pro $50 or $100, Max $200 to $800 a month", OUR_PRICE],
      ["Pick it if", "You want an AI employee in one app that also answers your phone", "You want your own AI to do the work, code you can read, and free companies"]
    ],
    choose: [
      "You want Ted to answer your business phone and make calls.",
      "You sell a lot: Foundable takes no fee of its own on sales, only Whop's processing fees.",
      "You don't use Claude, ChatGPT or another AI app, and want one app with everything."
    ],
    faq: [
      ["How much does Foundable cost?", `Free with a small weekly allowance (it may show ads). Basic is $20 a month, Pro $50 or $100, Max $200, $400 or $800. Ads through Foundable add a 20% fee. Checked ${COMPANY_BUILDERS_CHECKED}.`],
      ["Can I use Foundable from Claude?", "Yes. Foundable has an MCP server for Claude and ChatGPT, through which your AI asks Ted to do things and reads what he did."],
      ["What's different?", "Your own AI does the work, in the app you already use. Payments go to a Stripe account in your own name, the code is open source (AGPL-3.0), and companies are free."],
      OUR_COST_FAQ
    ]
  },
  {
    slug: "cofounder",
    name: "Cofounder",
    title: "Cofounder alternative: OpenPolsia, open source, in your own AI",
    description: "Cofounder (cofounder.co) vs OpenPolsia, side by side: who does the work, website, email, payments, ads and pricing. OpenPolsia runs your company in the AI you already use.",
    answer: "Cofounder's own agents run your company for $200 a month per company. With OpenPolsia, your own AI does the work, the code is open, and companies are free.",
    note: "This page is about cofounder.co.",
    checked: COMPANY_BUILDERS_CHECKED,
    rows: [
      ["What it is", "A fully autonomous company: its agents run customer acquisition, content and support", "A connector that lets your own AI start and run a company with you"],
      ["How you build", "Cofounder's web and iPhone apps; from Claude, ChatGPT, Cursor or Codex through its MCP server", OURS.build],
      ["Who does the work", "Its own agents, without an AI subscription of yours; work is paid from monthly credits", "Your own AI, when you ask it or on a routine you set; live payment changes wait for your click"],
      ["Website", "Built and hosted with a database on your own domain, up to 10 domains; repository, hosting and database under Cofounder's managed accounts", OURS.hosting],
      ["Email", "10 inboxes on your own domain, then $2 a month each; support replies", OURS.email],
      ["Payments", "Cofounder Payments by default: 1% of each payment on top of processing, sales tax collected and filed for you", OURS.payments],
      ["Ads", "Managed Google Search, Meta and TikTok ads, from your balance", OURS.ads],
      ["Social posts", "A Cofounder-run TikTok account plus 3 of your own social accounts", OURS.social],
      ["Price", "Scale: $200 per company a month, with agent work, hosting and research; the monthly credit expires at renewal, top-ups stay", OUR_PRICE],
      ["Pick it if", "You want agents that run the company without you, ads and sales tax included", "You want your own AI to do the work, code you can read, and free companies"]
    ],
    choose: [
      "You want agents that run sales, content and support without asking you.",
      "You sell in many places and want sales tax collected and filed for you.",
      "You want managed Google, Meta and TikTok ads in the same plan."
    ],
    faq: [
      ["How much does Cofounder cost?", `Scale is $200 per company a month, with agent work, hosting and research included; the monthly credit expires at renewal. Cofounder Payments adds 1% of each payment. Checked ${COMPANY_BUILDERS_CHECKED}.`],
      ["Can I use Cofounder from Claude?", "Yes. Cofounder has an MCP server for Claude, ChatGPT, Cursor and Codex. Its own agents do the work; you don't need an AI subscription of your own."],
      ["What's different?", "Your own AI does the work, in the app you already use. Payments go to a Stripe account in your own name, the code is open source (AGPL-3.0), and companies are free."],
      OUR_COST_FAQ
    ]
  },
  {
    slug: "lovable",
    name: "Lovable",
    title: "Lovable alternative: OpenPolsia runs the whole company in your own AI",
    description: "Lovable vs OpenPolsia, side by side: building, hosting, domain, email, payments, phone, ads and pricing. OpenPolsia works in the AI you already use.",
    answer: "Lovable builds apps in its own editor. OpenPolsia gives the AI you already use a whole company: site, inbox, domain, Stripe, phone.",
    rows: [
      ["What it is", "An AI app builder: you chat, it builds websites and web apps", "A connector that lets your own AI start and run a company with you"],
      ["How you build", "In Lovable's editor; also from ChatGPT, Claude or Cursor through its MCP server (all plans)", OURS.build],
      ["Hosting", "Publishes to lovable.app; a built-in backend: database, sign-in, storage, functions", OURS.hosting],
      ["Domain", "Your own domain on Pro and up; buy one in Lovable", OURS.domain],
      ["Email", "Sign-up and app emails from your own domain, set up for you", OURS.email],
      ["Payments", "Built-in Stripe or Paddle on Pro and up, at the provider's own price (Paddle 5% + 50¢)", OURS.payments],
      ["Phone", "Through your own Twilio account", OURS.phone],
      ["Ads", "Google, Facebook and Instagram ads from your own ad accounts; no Lovable fee on spend", OURS.ads],
      ["Social posts", "Drafts posts for you to publish", OURS.social],
      ["Code", "Two-way sync with GitHub, GitLab or Bitbucket; you own the code", OURS.code],
      ["Price", "Free: 5 build credits a day, up to 30 a month. Pro €25 and Business €50 a month (shown to us in euros); yearly: 2 months free", OUR_PRICE],
      ["Pick it if", "You want a visual app builder with a deep toolkit, and no fee on your sales", "You want your own AI to run the company around the app, from your phone too"]
    ],
    choose: [
      "You want a visual editor built for making apps, with design systems, Figma import and team roles.",
      "You sell a lot: its payments cost what Stripe or Paddle charge, with no fee of its own on sales.",
      "You run ads from your own ad accounts and want no fee on the spend."
    ],
    faq: [
      ["How much does Lovable cost?", `Free with 5 build credits a day, up to 30 a month. Pro is €25 a month and Business €50, as its pricing page showed them to us in euros on ${ALTERNATIVES_CHECKED}; paying yearly gives 2 months free.`],
      ["Can I use Lovable from Claude?", "Yes. Lovable has an MCP server for ChatGPT, Claude and Cursor, on all plans. It builds and publishes Lovable projects."],
      ["What does OpenPolsia add?", "A company around the app, in the same AI: an inbox your AI answers, a domain, a Stripe account in your name, a phone number and posts from your own accounts."],
      OUR_COST_FAQ
    ]
  },
  {
    slug: "base44",
    name: "Base44",
    title: "Base44 alternative: OpenPolsia runs the whole company in your own AI",
    description: "Base44 vs OpenPolsia, side by side: building, hosting, domain, email, payments, ads and pricing. OpenPolsia works in Claude, Grok Bot and other AI apps.",
    answer: "Base44 builds apps in its own editor. OpenPolsia lets your own AI start and run the company: site, inbox, domain, Stripe, phone.",
    rows: [
      ["What it is", "A no-code AI app builder: describe it, it builds frontend, backend, database, sign-in and payments", "A connector that lets your own AI start and run a company with you"],
      ["How you build", "In Base44's editor, its phone and Mac apps, or WhatsApp, Telegram and iMessage; from ChatGPT, Claude or Cursor through its MCP server (Builder and up)", OURS.build],
      ["Hosting", "Backend and database on every plan; up to 5 apps free, unlimited from Starter", OURS.hosting],
      ["Domain", "Connect one from Starter; buy one through Wix (first year free on yearly plans)", OURS.domain],
      ["Email", "App emails from your own domain; Google Workspace business email, bought in Base44", OURS.email],
      ["Payments", "Base44 Payments (by Wix, with Wix's fees), your own Stripe, or PayPal", OURS.payments],
      ["Phone", "A phone number for its Superagent assistant", OURS.phone],
      ["Ads", "Google and Meta campaigns; 15% service fee on ad spend", OURS.ads],
      ["Code", "Two-way GitHub sync from Builder; you own code and data", OURS.code],
      ["Price", "Free: 25 message credits a month. Starter $20, Builder $50, Pro $100, Elite $200 a month; 20% less yearly. Stripe and other services bill you directly", OUR_PRICE],
      ["Pick it if", "You want one builder app for everything, with chat apps, PayPal and Google Workspace email", "You want your own AI to run the company, open source, with free companies"]
    ],
    choose: [
      "You want one app to build in, on your computer, your phone or in WhatsApp.",
      "You want Google Workspace email, PayPal or many ready-made integrations in the same place.",
      "You sell a lot through your own Stripe: its pricing names no fee of its own on sales."
    ],
    faq: [
      ["How much does Base44 cost?", `Free with 25 message credits a month. Starter $20, Builder $50, Pro $100 and Elite $200 a month, or 20% less paid yearly. Checked ${ALTERNATIVES_CHECKED}.`],
      ["Can I use Base44 from Claude?", "Yes, from the Builder plan: its MCP server lets ChatGPT, Claude and Cursor create and change Base44 projects."],
      ["What does OpenPolsia add?", "A company around the app, in the AI you already use: an inbox your AI answers, a domain, a Stripe account in your name, a phone number and posts from your own accounts."],
      OUR_COST_FAQ
    ]
  }
];

/** The line every page ends with */
export const trademarkLine = (name: string) => `${name} is a trademark of its owner, named only to compare; OpenPolsia is not affiliated with it.`;

const CSS = `
.alt-top{padding:72px 0 0}
.alt-top h1{font-size:clamp(34px,4.6vw,54px);line-height:1.06;max-width:22ch}
.alt-top .ctas{margin-top:24px}
.alt-top .checked{color:var(--muted);font-size:13.5px;margin-top:14px}
.alt table{table-layout:fixed;min-width:620px}
.alt th:first-child,.alt td:first-child{width:20%}
.alt td{font-size:14.5px}
.alt td a{color:var(--forest)}
.alt tr.price td{background:var(--leaf)}
.alt-list{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:28px}
.alt-list a{padding:18px;border-radius:16px;background:var(--card);border:1px solid var(--rule);text-decoration:none;font-weight:600}
.alt-list a:hover{border-color:var(--forest)}
@media (max-width:720px){.alt-list{grid-template-columns:1fr}}
`;

const proseSection = (s: { h2: string; body: string }) => `  <section class="sec"><div class="wrap">
    <h2>${s.h2}</h2>
    <div class="prose">${s.body}</div>
  </div></section>
`;

function alternativePage(a: Alternative): string {
  const path = `/alternatives/${a.slug}`;
  const rows = a.rows
    .map(([what, theirs, ours]) => `<tr${what === "Price" ? ' class="price"' : ""}><td>${what}</td><td>${theirs}</td><td>${ours}</td></tr>`)
    .join("");
  const body = `
  <section class="alt-top"><div class="wrap">
    <h1>${a.name} alternative: OpenPolsia</h1>
    <p class="sec-sub">${a.answer}${a.note ? ` ${a.note}` : ""}</p>
    <div class="ctas">${GET_STARTED}</div>
  </div></section>
${a.news ? proseSection(a.news) : ""}${a.costs ? proseSection(a.costs) : ""}  <section class="sec alt"><div class="wrap">
    <h2>${a.name} and OpenPolsia</h2>
    <div class="tbl"><div class="tbl-scroll"><table><tr><th></th><th>${a.name}</th><th>OpenPolsia</th></tr>${rows}</table></div></div>
    <p class="legal">${a.name}'s side: its own public pages, checked ${a.checked || ALTERNATIVES_CHECKED}. Prices change: check theirs before you buy.</p>
  </div></section>
  <section class="sec"><div class="wrap">
    <h2>Who should choose ${a.name}</h2>
    <div class="prose"><ul>${a.choose.map((c) => `<li>${c}</li>`).join("")}</ul></div>
  </div></section>
${a.stuck ? proseSection(a.stuck) : ""}${a.moving ? proseSection(a.moving) : ""}  <section class="sec"><div class="wrap"><h2>Questions</h2>${faqBlock(a.faq)}<p class="note">Other comparisons: <a href="/alternatives">alternatives</a>, <a href="/capabilities">per tool</a>.</p></div></section>
  <section class="band"><div class="wrap"><div><h2>Try it in your own AI</h2><p>Companies are free.</p></div><div class="ctas">${GET_STARTED}</div></div></section>
  <div class="wrap"><p class="legal">${trademarkLine(a.name)}</p></div>`;
  return page({ path, title: a.title, description: a.description, body, css: CSS, ld: [appLd(path, a.about || a.description), faqLd(a.faq)] });
}

function alternativesIndex(): string {
  const names = ALTERNATIVES.map((a) => a.name).join(", ").replace(/, ([^,]*)$/, " and $1");
  const description = `OpenPolsia next to ${names}: who does the work, what's included and what it costs, from their own pages.`;
  const body = `
  <section class="alt-top"><div class="wrap">
    <h1>OpenPolsia as an alternative</h1>
    <p class="sec-sub">OpenPolsia is not Polsia: it is an open-source company builder that works inside your own AI, such as Claude or ChatGPT, with the website, domain, email and Stripe payments. Below, side by side with ${names}, from their own pages.</p>
    <nav class="alt-list" aria-label="Alternatives">${ALTERNATIVES.map((a) => `<a href="/alternatives/${a.slug}">${a.name} alternative</a>`).join("")}</nav>
    <p class="note" style="margin-top:20px">Per tool (Vercel, Stripe, Twilio and more): <a href="/capabilities">compared</a>.</p>
    <div class="ctas" style="margin-top:28px">${GET_STARTED}</div>
  </div></section>
  <div class="wrap"><p class="legal">${ALTERNATIVES.map((a) => trademarkLine(a.name)).join(" ")}</p></div>`;
  return page({
    path: "/alternatives",
    title: `OpenPolsia as an alternative to ${names}`,
    description,
    body,
    css: CSS,
    ld: [appLd("/alternatives", description), { "@type": "ItemList", itemListElement: ALTERNATIVES.map((a, i) => ({ "@type": "ListItem", position: i + 1, name: `${a.name} alternative`, url: `${SITE}/alternatives/${a.slug}` })) }]
  });
}

/** Path → page, for GUIDE_PAGES (guides.ts) */
export function alternativesPages(): Record<string, string> {
  return {
    "/alternatives": alternativesIndex(),
    ...Object.fromEntries(ALTERNATIVES.map((a) => [`/alternatives/${a.slug}`, alternativePage(a)]))
  };
}
