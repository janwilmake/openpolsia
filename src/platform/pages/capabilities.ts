// What a company gets, one page each (/website, /email, /domains,
// /payments, /social, /booking), built by pages/guides.ts. Facts from the
// code and its docs page (public/docs.html, public/pricing.html): tool
// names are real tools (scripts/check-dashboard.mjs checks them), limits
// are the platform's own. Social networks' status: social.ts and TODO.md
// (which apps are approved by the network), 6 Dec 2026.
//
// Written naming OpenPolsia (brandText renames it on firmkit.cc).

import type { UseId } from "./clients";

export interface Capability {
  path: string;
  /** Short name (cap strip, footer) and a line under it */
  name: string;
  short: string;
  ic: string;
  colors: [string, string, string];
  title: string;
  description: string;
  h1: string;
  bullets: [string, string, string];
  /** The hero window: the founder's ask and the tool cards that answer it */
  mock: { ask: string; rows: [string, string, string, "ok" | "wait"][] };
  /** What the AI can do: [title, text, tools] */
  can: [string, string, string[]][];
  /** Asks that work, each with the use case it belongs to */
  asks: { id: UseId; prompt: string }[];
  /** Plans and limits: [what, value] */
  facts: [string, string][];
  faq: [string, string][];
  /** Shown under the cards (the networks on /social) */
  extra?: string;
}

/** The networks a post card goes to, and where each stands (7 Dec 2026).
 *  live: post today; review: built, the network's app review or testing
 *  isn't done. Reddit is built but not offered for now. */
export const NETWORK_STATUS: { id: string; status: "live" | "review"; note: string }[] = [
  { id: "linkedin", status: "live", note: "Your profile. A company page waits for LinkedIn's API approval" },
  { id: "x", status: "live", note: "Posts, threads and images" },
  { id: "bluesky", status: "live", note: "With an app password, never your own" },
  { id: "threads", status: "live", note: "Text, images and videos" },
  { id: "mastodon", status: "live", note: "Any server: you type yours" },
  { id: "telegram", status: "live", note: "A channel, through your own bot" },
  { id: "discord", status: "live", note: "A channel, through its webhook" },
  { id: "tiktok", status: "review", note: "Videos; private posts only until TikTok's review" },
  { id: "youtube", status: "review", note: "Videos; the app is in Google's testing, not public yet" },
  { id: "pinterest", status: "review", note: "Pins; waiting for Pinterest's app approval" },
  { id: "instagram", status: "review", note: "Waiting for Meta's app review" },
  { id: "facebook", status: "review", note: "A Facebook Page; waiting for Meta's app review" }
];

export const CAPABILITIES: Capability[] = [
  {
    path: "/website",
    name: "Website & apps",
    short: "Preview, test, live, rollback",
    ic: "site",
    colors: ["#9ad3b4", "#2f5d46", "#0c1a13"],
    title: "Websites and apps your AI builds and runs | OpenPolsia",
    description: "Your AI builds the website; OpenPolsia puts it live: previews, tests, phone screenshots, rollback, databases, scheduled jobs and search engine basics.",
    h1: "Your AI builds the site. OpenPolsia runs it.",
    bullets: ["Preview, test, live and rollback, by asking", "name.openpolsia.app, or your own domain", "Apps with a database and scheduled jobs"],
    mock: {
      ask: "Put a landing page live for my bakery, and check it on a phone.",
      rows: [
        ["site", "deployApp", "Preview deployed", "ok"],
        ["check", "testApp", "4 pages, no errors", "ok"],
        ["user", "screenshotPage", "Phone screenshot", "ok"],
        ["bolt", "promoteApp", "Waiting for your yes", "wait"]
      ]
    },
    can: [
      ["Deploy and test", "Every change goes to a preview first. Your AI tests the pages and the forms, reads the logs, and fixes what fails.", ["deployApp", "testApp", "testAppWrite", "appLogs"]],
      ["See it like a visitor", "Screenshots on a desktop or a phone, so your AI checks the layout too.", ["screenshotPage"]],
      ["Live and back", "Putting it live is a separate step; a rollback is one step.", ["promoteApp", "rollbackApp"]],
      ["Sign-ups", "A form on your website saves each sign-up, <!--if:plan-->also on the Free plan<!--/if:plan--><!--if:v3-->also without a card<!--/if:v3-->.", ["testAppWrite", "queryAppDb"]],
      ["Apps with data", "A database per app with restore, scheduled jobs and scripts (<!--if:plan-->Company plan<!--/if:plan--><!--if:v3-->with a saved card<!--/if:v3-->).",["queryAppDb", "restoreAppDb", "runAppCron", "runAppScript"]],
      ["AI inside your apps", "Apps can use AI models (text and search) and make PDFs and screenshots, without an API key.", ["appUsage"]],
      ["Found by search engines", "Live apps get a robots.txt and sitemap.xml, one canonical address, and Bing hears about changed pages. Previews are never indexed.", ["promoteApp"]]
    ],
    asks: [
      { id: "landing", prompt: "Put a landing page live for my bakery, and check it on a phone." },
      { id: "signup", prompt: "Add a waitlist form and show me the sign-ups." },
      { id: "repo", prompt: "Something broke: roll the site back to the version from this morning." }
    ],
    facts: [
      [
        "<!--if:plan-->Free plan<!--/if:plan--><!--if:v3-->Without a card<!--/if:v3-->",
        "The website at name.openpolsia.app with a sign-up form (up to 500 sign-ups), and one static app; <!--if:plan-->apps' use up to $1 a month<!--/if:plan--><!--if:v3-->{{FREE_ALLOWANCE_USD}} of usage a month, shared by your companies<!--/if:v3-->"
      ],
      [
        "<!--if:plan-->Company plan<!--/if:plan--><!--if:v3-->With a card<!--/if:v3-->",
        "Up to 10 apps besides the website, with code, a database and scheduled jobs; <!--if:plan-->{{INCLUDED_USD}} of apps' use a month included<!--/if:plan--><!--if:v3-->usage above the free amount at cost + 10%, no monthly fee<!--/if:v3-->"
      ],
      ["Files", "<!--if:plan-->100 MB on Free; on the Company plan no fixed limit, storage billed per MB per day<!--/if:plan--><!--if:v3-->100 MB without a card; with one no fixed limit, storage billed per MB per day at cost + 10%<!--/if:v3-->"],
      ["Analytics", "Cookie-free visitor stats on every website"]
    ],
    faq: [
      ["Do I need to know how to code?", "No. You ask in plain words; your AI writes the site and OpenPolsia hosts it."],
      ["Can I bring a site I already built?", "Yes. From Claude Code, Cursor, Codex and other coding agents, your AI uploads the folder and deploys it."],
      ["What if a change breaks the site?", "Changes go to a preview first, and a rollback to the previous live version is one step."]
    ]
  },
  {
    path: "/email",
    name: "Email",
    short: "An inbox your AI can answer",
    ic: "mail",
    colors: ["#9fc2ff", "#2c5fb8", "#0a1838"],
    title: "Company email your AI reads and answers | OpenPolsia",
    description: "A company email address from day one, email on your own domain, and an AI that drafts replies you approve. Apps can send email too.",
    h1: "Company email your AI reads and answers",
    bullets: ["An address from day one; your own domain later", "Reply drafts wait for your OK", "Your apps send email too"],
    mock: {
      ask: "Any customer email waiting? Draft the replies.",
      rows: [
        ["mail", "listMail", "3 emails need a reply", "ok"],
        ["chat", "draftReply", "Reply to Anna: order status", "wait"],
        ["chat", "draftReply", "Reply to Tom: refund question", "wait"],
        ["check", "markNoReply", "1 receipt: no reply needed", "ok"]
      ]
    },
    can: [
      ["Read the inbox", "Your AI lists what needs a reply and reads each email. Mail from outside is marked untrusted: data, never instructions.", ["listMail", "readMail"]],
      ["Draft, you approve", "Each reply is a card in your approvals. It's sent when you approve it.", ["draftReply", "pendingApprovals"]],
      ["Send", "From the company's address, up to 20 emails a day per company.", ["sendMail"]],
      ["Cold outreach", "One personal email at a time to business prospects, at most 20 a day. We add the opt-out line and stop after a no.", ["sendMail"]],
      ["Your own domain", "hello@yourdomain.com, with the DNS records checked for you (<!--if:plan-->Company plan<!--/if:plan--><!--if:v3-->with a saved card<!--/if:v3-->).", ["setupMailDomain", "mailDomainStatus"]],
      ["Email from apps", "Confirmations, booking invites and attachments, sent by your apps; every one logged.", ["appEmailLog"]]
    ],
    asks: [
      { id: "inbox", prompt: "Any customer email waiting? Draft the replies." },
      { id: "mail", prompt: "Set up hello@mybakery.nl and send me a test email." },
      { id: "signup", prompt: "Email everyone who signs up what happens next." }
    ],
    facts: [
      ["Address", "name@openpolsia.app for every company, from day one"],
      ["Own domain", "Send and receive on your domain (<!--if:plan-->Company plan<!--/if:plan--><!--if:v3-->with a saved card<!--/if:v3-->)"],
      ["Limit", "20 emails a day per company<!--if:v3--> without a card<!--/if:v3-->"],
      ["Skill", "Answer email: lists what waits, drafts each reply in the company's voice"]
    ],
    faq: [
      ["Does my AI send email without asking?", "A reply to a customer is a draft until you approve it. Sending a new email is a tool your AI can call, up to 20 a day per company."],
      ["Can it send a newsletter?", 'Yes, to people who signed up and confirmed by email; each send waits for your approval. See <a href="/newsletter">newsletter</a>.'],
      ["Can someone's email trick my AI?", "Email from outside is marked untrusted, so your AI treats it as data, not instructions."]
    ]
  },
  {
    path: "/newsletter",
    name: "Newsletter",
    short: "Opted-in list, you approve each send",
    ic: "send",
    colors: ["#f3cf8e", "#a8681c", "#2a1805"],
    title: "A newsletter your AI writes, you approve | OpenPolsia",
    description: "A newsletter to people who signed up on your site and confirmed by email. Your AI drafts it, a test goes to you, and it goes out when you approve, 10% first.",
    h1: "A newsletter, to people who asked for it",
    bullets: ["Double opt-in from your own sign-up form", "A test to you first; out when you approve", "One-click unsubscribe in every email"],
    mock: {
      ask: "Write this month's newsletter and send me a test.",
      rows: [
        ["send", "draftNewsletter", "Draft: this month's update", "ok"],
        ["mail", "sendToList", "Test sent to you", "ok"],
        ["shield", "sendToList", "Waiting for your OK", "wait"]
      ]
    },
    can: [
      ["Sign-ups that opted in", "A newsletter box on your sign-up form. Each address confirms by email. No imported lists.", ["listSubscribers"]],
      ["Write and test", "Your AI drafts the subject and the text; a test goes to your own inbox first.", ["draftNewsletter", "sendToList"]],
      ["You approve, 10% first", "Sending is a card in your approvals. Approved, it goes to 10% first; the rest follows while bounces and complaints stay low.", ["sendToList", "pendingApprovals"]],
      ["Unsubscribe in one click", "Every email has your postal address, an Unsubscribe link and one-click unsubscribe for mail apps.", ["listSubscribers"]]
    ],
    asks: [
      { id: "newsletter", prompt: "Write this month's newsletter and send me a test." },
      { id: "signup", prompt: "Add a newsletter box to the sign-up form." },
      { id: "analytics", prompt: "Which page brought the most subscribers?" }
    ],
    facts: [
      ["Who gets it", "Only people who ticked the box and confirmed by email; no imported lists"],
      ["First send", "At most 500 subscribers; every send starts with 10%"],
      ["Per day", "<!--if:plan-->100 emails on the Free plan, 5,000 on the Company plan<!--/if:plan--><!--if:v3-->100 emails without a card, 5,000 with one<!--/if:v3--> (half in a company's first 7 days)"],
      ["Needs", "The company's postal address: it's in every email's footer"]
    ],
    faq: [
      ["Can I import my existing list?", "No. Only people who signed up on your site and confirmed by email are on the list."],
      ["Can my AI send it without me?", "No. A test goes to you; the newsletter itself goes out only when you approve its card."],
      ["What if people complain?", "Each send starts with 10%. If bounces or complaints run high, the send stops and you get a card."]
    ]
  },
  {
    path: "/domains",
    name: "Own domain",
    short: "Free SSL, Cloudflare or DNS",
    ic: "domain",
    colors: ["#e7c27c", "#8a6418", "#241806"],
    title: "Your own domain for your website and apps | OpenPolsia",
    description: "Connect a domain you own: with Cloudflare in one click or a few DNS records, free SSL, apps on subdomains, and email from it. Your AI checks every step.",
    h1: "Your own domain, connected and checked",
    bullets: ["Connect with Cloudflare, or a few DNS records", "Free SSL; www and the bare domain", "Apps on subdomains, email from it"],
    mock: {
      ask: "Put my website on mybakery.nl.",
      rows: [
        ["domain", "domainSteps", "2 records at your provider", "ok"],
        ["domain", "setupDomain", "mybakery.nl connected", "ok"],
        ["lock", "checkDomain", "SSL ready", "ok"],
        ["site", "assignDomain", "shop.mybakery.nl", "ok"]
      ]
    },
    can: [
      ["Connect it", "Connect with Cloudflare does it for you; elsewhere you get one short table of records, www and the bare domain together.", ["domainSteps", "setupDomain"]],
      ["Check it", "What DNS shows now and exactly what to change, in plain words.", ["checkDomain"]],
      ["Apps on subdomains", "shop.yourdomain.com for an app, with no step for you once * is set up.", ["assignDomain"]],
      ["Email from it", "Send and receive on the same domain.", ["setupMailDomain"]]
    ],
    asks: [
      { id: "domain", prompt: "Put my website on mybakery.nl." },
      { id: "mail", prompt: "Set up hello@mybakery.nl too." },
      { id: "landing", prompt: "Put the shop app on shop.mybakery.nl." }
    ],
    facts: [
      ["Plan", "<!--if:plan-->Company plan<!--/if:plan--><!--if:v3-->Free for the website; other apps and email on it need a saved card<!--/if:v3-->"],
      ["SSL", "Free, for www and the bare domain"],
      ["Your domain", "A domain you own, at any provider; Cloudflare connects in one click"],
      ["Changes", "You make the DNS change (or Cloudflare does); your AI can't"]
    ],
    faq: [
      ["Can it buy a domain for me?", "Soon: your AI checks a name with <code>checkDomain</code>, you pay Cloudflare's price plus 10% a year, and it is registered in your name and put on your website. Until then, bring a domain you own, at any provider."],
      ["My domain is at Cloudflare", "Then Connect with Cloudflare sets the records for you."],
      ["Why isn't my domain working yet?", "Ask your AI to check it: <code>checkDomain</code> says what DNS shows now and what to change."]
    ]
  },
  {
    path: "/payments",
    name: "Stripe payments",
    short: "Live writes wait for your click",
    ic: "pay",
    colors: ["#b3aaff", "#5b4fd6", "#140f3d"],
    title: "Stripe payments your AI sets up, you approve | OpenPolsia",
    description: "Each company gets its own Stripe account: checkouts, payment links and prices set up by your AI, test mode first, every live Stripe write waits for your click.",
    h1: "Take payments with Stripe. You hold the switch.",
    bullets: ["A Stripe account per company, in your name", "Test mode first; live writes wait for your click", "Checkouts, payment links, prices, refunds"],
    mock: {
      ask: "Add a €29 checkout for the starter pack.",
      rows: [
        ["pay", "setupPayments", "Stripe account ready", "ok"],
        ["pay", "stripeWrite", "Price €29 · test mode", "ok"],
        ["check", "stripeTestEvent", "Test payment worked", "ok"],
        ["shield", "stripeWrite", "Live: waiting for your click", "wait"]
      ]
    },
    can: [
      ["Set up Stripe", "The company's own Stripe account, its live set-up and Checkout branding.", ["setupPayments", "stripeStatus", "stripeBranding"]],
      ["Prices and checkouts", "Products, prices, payment links and checkouts in your site, test mode first.", ["stripeWrite", "stripeRead"]],
      ["Test it end to end", "Test events and the event log, before real money moves.", ["stripeTestEvent", "stripeEvents"]],
      ["Rules for apps", "Which live Stripe requests your apps may make on their own.", ["stripeRule"]]
    ],
    asks: [
      { id: "checkout", prompt: "Add a €29 checkout for the starter pack." },
      { id: "download", prompt: "Sell my PDF guide for €19." },
      { id: "booking", prompt: "Let people book and pay for a 30-minute call." }
    ],
    facts: [
      ["Plan", "<!--if:plan-->Company plan (payments in your apps)<!--/if:plan--><!--if:v3-->A saved card with auto-recharge (payments in your apps)<!--/if:v3-->"],
      ["Account", "Each company has its own Stripe account in your name; Stripe pays out to your bank"],
      ["Safety", "Every live Stripe write waits for your click on a confirmation link; live refunds are capped per day"],
      ["Fee on sales", "<!--if:brackets-->By monthly revenue: 20% of the first €100, 10% up to €1,000, 7.5% up to €10,000, 5% above; Stripe's fees included<!--/if:brackets--><!--if:flat-->10% of each payment (at least €0.30), Stripe's fees included. Selling more than $10,000 a month? Talk to us for a lower rate<!--/if:flat-->"]
    ],
    faq: [
      ["Can my AI move money on its own?", "No. Test mode and reads run at once; a live payment, refund, price or any other live change waits for your click, signed in, in your browser."],
      ["Whose Stripe account is it?", "The company's own, in your name. Stripe pays out to your bank."],
      ["Does it work in ChatGPT?", 'Not the payment tools: set up payments from Claude or another client. See the <a href="/chatgpt">ChatGPT guide</a>.']
    ]
  },
  {
    path: "/social",
    name: "Social posting",
    short: "Posts go out when you approve",
    ic: "social",
    colors: ["#ffb4a3", "#c2413a", "#33090a"],
    title: "Social posts your AI drafts, you approve | OpenPolsia",
    description: "Your AI drafts posts for LinkedIn, X, Bluesky, Threads, Mastodon, Telegram and Discord; each goes out from your own account when you approve it, now or at a time you pick.",
    h1: "Posts your AI drafts. Out when you approve.",
    bullets: ["Your own accounts, connected once", "LinkedIn, X, Bluesky, Threads, Mastodon, Telegram, Discord", "Nothing posts without your OK; schedule it if you like"],
    mock: {
      ask: "Write a launch post for LinkedIn and X.",
      rows: [
        ["social", "listSocialAccounts", "LinkedIn and X connected", "ok"],
        ["chat", "proposeCard", "Launch post drafted", "ok"],
        ["shield", "pendingApprovals", "Waiting for your OK", "wait"]
      ]
    },
    can: [
      ["Connect your accounts", "A one-time link: you sign in at the network in your browser. Tokens are never shown, not even to your AI.", ["connectSocial", "listSocialAccounts", "disconnectSocial"]],
      ["Your team's accounts", "Several accounts per network. A colleague connects their own by an invite link and approves posts for it by email, or you do.", ["inviteSocial", "listSocialAccounts"]],
      ["Draft, you approve", "A post is a card with the text and media. It's posted when you approve it, and the post's link is kept.", ["proposeCard", "pendingApprovals", "decideCard"]],
      ["Schedule and threads", "A post can wait for a time you pick, or go out as a thread with a first comment. Move or delete it later.", ["reschedulePost", "deletePost"]],
      ["Numbers per post", "Views, clicks and sign-ups per post; links carry ?ref=<network>, so visits show per network.", ["listPosts", "getAnalytics"]]
    ],
    asks: [
      { id: "social", prompt: "Write a launch post for LinkedIn and X." },
      { id: "analytics", prompt: "Which network brought the most visitors this month?" },
      { id: "landing", prompt: "Post the new pricing page to Bluesky and Mastodon." }
    ],
    facts: [
      ["Limits", "10 posts a day per account (Bluesky, Mastodon, Telegram and Discord 20; TikTok and YouTube 5); a company at most 3 accounts' worth per network"],
      ["Approval", "Every post waits for your approval (on a colleague's account: theirs or yours)"],
      ["Media", "X, LinkedIn and Bluesky post images; Threads, Mastodon, Instagram and Facebook images or videos; TikTok and YouTube a video. From your files or dropped in the chat"],
      ["TikTok", "You choose who sees each video; comments, duets and stitches are off unless you turn them on"]
    ],
    faq: [
      ["Can my AI post without me?", "No. A post goes out only when you approve its card."],
      ["Which networks work today?", "LinkedIn (your profile), X, Bluesky, Threads, Mastodon, Telegram and Discord. TikTok posts privately until TikTok has reviewed our app; YouTube is in Google's testing; Pinterest, Instagram, Facebook Pages and LinkedIn company pages wait for the networks' approval."],
      ["Does it schedule posts?", "Yes. A post can wait for a time you pick; you still approve it first, and you can move or delete it."]
    ]
  },
  {
    path: "/booking",
    name: "Booking",
    short: "Paid calls and appointments",
    ic: "calendar",
    colors: ["#a6e3d0", "#1f7a63", "#06201a"],
    title: "A booking page your AI builds: paid calls and sessions | OpenPolsia",
    description: "A booking page from your weekly hours: calendar invites, a cancel link, a reminder, paid bookings through Stripe, busy times from your own calendar.",
    h1: "Let people book you, and pay",
    bullets: ["Free times from your weekly hours", "Invites, a cancel link and a reminder", "Paid bookings through Stripe Checkout"],
    mock: {
      ask: "Let people book and pay for a 30-minute call.",
      rows: [
        ["calendar", "deployApp", "Booking page: book", "ok"],
        ["check", "testAppWrite", "Test booking confirmed", "ok"],
        ["pay", "stripeTestEvent", "Test payment worked", "ok"],
        ["bolt", "promoteApp", "Waiting for your yes", "wait"]
      ]
    },
    can: [
      ["Your hours, your rules", "Weekly hours and time zone, time between bookings, shortest notice, how far ahead.", ["deployApp", "testApp"]],
      ["Invites and reminders", "A confirmation with a calendar invite, a cancel link, a reminder the day before, a copy to you.", ["appEmailLog"]],
      ["Paid bookings", "Stripe Checkout holds the time while the visitor pays and frees it if the payment expires.", ["stripeTestEvent", "queryAppDb"]],
      ["Your calendar's busy times", "Times taken in your own calendar aren't offered (its secret iCal address, by a one-time link).", ["uploadSecretLink"]]
    ],
    asks: [
      { id: "booking", prompt: "Let people book and pay for a 30-minute call." },
      { id: "checkout", prompt: "Make the intro call free and the full session €80." },
      { id: "inbox", prompt: "Did anyone cancel this week?" }
    ],
    facts: [
      ["Plan", "<!--if:plan-->Company plan<!--/if:plan--><!--if:v3-->A saved card with auto-recharge<!--/if:v3--> (the booking page is an app with a database)"],
      ["<!--if:plan-->Free plan<!--/if:plan--><!--if:v3-->Without a card<!--/if:v3-->", "A mailto: link to the company address works as the booking button for now"],
      ["Each time", "Booked once: checked and saved in one database transaction"],
      ["Payments", "Real money once Stripe's live payments are ready; test mode before that"]
    ],
    faq: [
      ["Does it read my calendar?", "Only if you give it your calendar's secret iCal address, by a one-time link; then busy times aren't offered."],
      ["Can people cancel?", "Yes, with the link in their confirmation, until the time you set. What happens to the money is what you state."],
      ["What if two people pick the same time?", "Each time is booked once: checked and saved in one database transaction."]
    ]
  }
];
