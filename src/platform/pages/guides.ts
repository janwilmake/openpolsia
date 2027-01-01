// The guides: one page per AI client (/claude, /cursor, ...: clients.ts),
// one per thing a company gets (/website, /email, ...: capabilities.ts),
// and /agents listing the clients (/vs/polsia is /alternatives/polsia now,
// /vs/diy is gone: GUIDE_REDIRECTS).
// People search "<product> for <client>", so each client gets its own
// page: the hero in that client's colours, 3 steps, use cases, what works
// there, FAQ (with schema.org JSON-LD), links to the others.
//
// Built from the design kit (site-kit.ts). Written naming OpenPolsia and
// openpolsia.com, like the pages in public/: the worker serves them
// through brandText, so firmkit.ai shows Firmkit. The connector URL
// carries ?ref=<client> (mcp-oauth.ts refOf), so connections are counted
// per page. /sitemap.xml and /robots.txt of the brand sites list these
// (sitemapXml, robotsTxt) on SEO_HOME (site-seo.ts); founders' apps have
// their own (app-seo.ts).

import { REPO_URL, brandOfHost, brandText } from "../brand";
import { LANG_CODES, landingPath } from "../strings";
import { CAPABILITIES, EMAIL_MCP, EMAIL_MCP_CHECKED, NETWORK_STATUS, type Capability } from "./capabilities";
import { CLIENTS, SIGN_IN_WAYS, USES, type ClientGuide, type Support } from "./clients";
import {
  CHATGPT_LISTING,
  MARK,
  MCP_URL,
  NETWORK_LOGOS,
  ONE_LINER,
  SITE,
  appLd,
  claudeAddUrl,
  copyBox,
  esc,
  exchange,
  faqBlock,
  faqLd,
  floatsOf,
  hero,
  heroMock,
  icon,
  logo,
  page,
  plain,
  section,
  tile,
  urlFor,
  type ClientUi
} from "./site-kit";
import { worksWithPage } from "./works-with";
import { capabilitiesPage } from "./compare";
import { cloudflarePage } from "./cloudflare";
import { forAiAgenciesPage } from "./for-ai-agencies";
import { forTeamsPage } from "./for-teams";
import { cofounderPage } from "./cofounder";
import { chatgptWebsitePage } from "./chatgpt-website";
import { claudeWebsitePage } from "./claude-website";
import { grokWebsitePage } from "./grok-website";
import { siDomainPage } from "./si-domain";
import { helpPage } from "./help";
import { alternativesPages } from "./alternatives";
import { BLOG_PATHS, POSTS } from "./blog-posts";
import { SEO_HOME } from "../site-seo";

export { CLIENTS as CLIENT_GUIDES, CAPABILITIES };
export type { ClientGuide };

/** The thing the brand's own pages look like (our window mock) */
const OUR_UI: ClientUi = { kind: "chat", bg: "#f7f5ef", panel: "#efece3", ink: "#14130f", muted: "#6b6a62", accent: "#2f5d46", me: "#e5e1d5" };

const SUPPORT_LABEL: Record<Support, string> = { yes: "Yes", no: "No", part: "Partly" };
const supportBadge = (s: Support, text = SUPPORT_LABEL[s]) => `<span class="${s}">${s === "yes" ? icon("check") : s === "part" ? icon("clock") : ""}${text}</span>`;

const startFree = `<a class="btn btn-o" href="#setup">Start free${icon("arrow")}</a>`;
const copyCta = (url: string, cls = "btn btn-w") => `<a class="${cls}" href="#setup" data-copy="${url}">${icon("copy")}<span>Copy connector URL</span></a>`;
const addCta = (c: ClientGuide, cls = "btn btn-w") =>
  c.add ? `<a class="${cls}" href="${c.add.href}"${c.add.href.startsWith("https:") ? ' target="_blank" rel="noopener"' : ""}>${logo(c.logo)}${c.add.label}</a>` : copyCta(urlFor(c.ref), cls);

/** What the company gets: the capability pages, files and analytics, and
 *  the networks posts go to */
/** The capability pages as a grid of links, and one more tile */
export function capGrid(more = `<a class="cap" href="/docs"><span class="cap-ic">${icon("chart")}</span><span><b>Analytics</b><small>Cookie-free, per channel</small></span></a>`): string {
  return `<div class="caps">${CAPABILITIES.map((c) => `<a class="cap" href="${c.path}"><span class="cap-ic">${icon(c.ic)}</span><span><b>${c.name}</b><small>${c.short}</small></span></a>`).join("")}${more}</div>`;
}

/** The social inbox where it works today (social/inbox-<network>.ts). The
 *  Meta networks, WhatsApp and Google reviews wait for the platforms'
 *  approval: only a "coming soon" line until they work. */
const INBOX_NETWORKS: [string, string][] = [
  ["X", "Mentions and replies"],
  ["Bluesky", "Mentions, replies and DMs"],
  ["Mastodon", "Mentions, replies and DMs"],
  ["Telegram", "Your bot's DMs, and replies in your channel's discussion group"]
];

function capStrip(): string {
  const nets = NETWORK_STATUS.map((n) => `<span class="tile${n.status === "live" ? "" : " soon"}" title="${NETWORK_LOGOS[n.id].name}">${logo(NETWORK_LOGOS[n.id].logo, NETWORK_LOGOS[n.id].name)}</span>`).join("");
  return `${capGrid()}
    <div class="netrow">${nets}<small>Posts to LinkedIn, X, Bluesky, Mastodon, Telegram and Discord today; answers comments and DMs on Bluesky, Mastodon and Telegram, and mentions on X. <a href="/social">All networks</a></small></div>`;
}

const HOW_IT_WORKS = `<div class="grid g3 hiw">
      <div class="card"><span class="cap-ic">${icon("plug")}</span><h3>One connector</h3><p>One URL gives your AI the website, email, domain, Stripe, social posts and files. Nothing to host yourself.</p></div>
      <div class="card"><span class="cap-ic">${icon("lock")}</span><h3>Sign in, no keys</h3><p>OAuth: you sign in with ${SIGN_IN_WAYS}, and allow the client. One connection reaches all your companies; revoke it any time.</p></div>
      <div class="card"><span class="cap-ic">${icon("shield")}</span><h3>Your OK where it counts</h3><p>Live Stripe writes, ad campaigns and deleting a company wait for your own click. Before it posts, your AI is told to ask you.</p></div>
    </div>`;

function clientCards(list: ClientGuide[], here = ""): string {
  return `<div class="clients">${list
    .map((c) => `<a class="cl${c.path === here ? " here" : ""}" href="${c.path}">${tile(c.logo, c.name)}<span><b>${c.name}</b><small>${c.connects}</small></span></a>`)
    .join("")}</div>`;
}

/** Every client as a logo and its name, each to its guide (/agents; the
 *  table below it has the details) */
const logoGrid = (list: ClientGuide[]) => `<div class="lgrid">${list.map((c) => `<a class="lg" href="${c.path}">${tile(c.logo, c.name)}<b>${c.name}</b></a>`).join("")}</div>`;

function useCards(list: { id: keyof typeof USES; prompt: string }[]): string {
  return `<div class="grid g3">${list
    .map(({ id, prompt }) => {
      const u = USES[id];
      return `<div class="card use"><div class="use-h"><span class="cap-ic">${icon(u.cap)}</span><h3>${u.title}</h3></div><p class="say">“${prompt}”</p><p>${u.does}</p><p class="tools">${u.tools.map((t) => `<code>${t}</code>`).join("")}</p></div>`;
    })
    .join("")}</div>`;
}

const SHARED_FAQ: [string, string][] = [["Is OpenPolsia open source?", `Yes: AGPL-3.0, <a href="${REPO_URL}">on GitHub</a>.`]];

const trademark = (name: string, maker: string, formerly?: string) =>
  `${name} is a product of ${formerly ? `${maker}, formerly ${formerly}` : maker.replace(/\.$/, "")}. Named here only to say OpenPolsia works with it; OpenPolsia is not affiliated with or endorsed by ${maker.replace(/\.$/, "")}.`;

/** Connect / Approve / Ask for a client; `box` replaces step 1's copy box
 *  (the landing page shows the plain URL its own button adds) */
export function stepCards(c: ClientGuide, box: { label: string; text: string } = { label: c.connect.label, text: c.connect.box }): string {
  return `<div class="steps">
      <div class="card step"><div class="step-h"><span class="num">1</span>Connect<span class="badge">${icon("clock")}about a minute</span></div>
        <h3>${c.add ? c.add.label : "Add the connector"}</h3><p>${c.connect.text}</p>${copyBox(box.label, box.text)}</div>
      <div class="card step"><div class="step-h"><span class="num">2</span>Approve<span class="badge">${icon("clock")}30 seconds</span></div>
        <h3>Sign in and allow</h3><p>Sign in with ${SIGN_IN_WAYS}, and allow ${c.name}. One connection reaches all your companies.</p>
        <div class="consent"><div class="who">${tile(c.logo, c.name)}<span class="arr">→</span>${MARK}OpenPolsia</div><div class="row">${icon("check")}Works on all your companies</div><div class="row">${icon("shield")}Live payments still wait for your click</div><span class="allow">Allow</span></div></div>
      <div class="card step"><div class="step-h"><span class="num">3</span>Ask<span class="badge live">live in ${c.name}</span></div>
        <h3>Ask for what you need</h3>${exchange({ ask: c.ask.prompt, reply: c.ask.reply, tools: c.ask.tools })}</div>
    </div>`;
}

/** A client nothing shows can add us (clients.ts unproven): only what we
 *  know, no steps, no mock and no "works with it" */
function unprovenPage(c: ClientGuide): string {
  const body = `
  <section class="sec plain"><div class="wrap">
    <h1>${c.h1}</h1>
    ${c.steps}
    ${clientCards(CLIENTS.filter((o) => o.path === "/poke" || o.path === "/pally"))}
    <h2>Want to try it?</h2>
    <p>${c.connect.text}</p>
    ${copyBox(c.connect.label, c.connect.box)}
    ${c.more}
  </div></section>
${section({ h2: "Questions", body: faqBlock(c.faq) })}
  <div class="wrap"><p class="legal">${c.name} is a product of ${c.maker}. OpenPolsia is not affiliated with or endorsed by ${c.maker}.</p></div>`;
  return page({ path: c.path, title: c.title, description: c.description, body, ld: [appLd(c.path, c.description), faqLd(c.faq)] });
}

function clientPage(c: ClientGuide): string {
  if (c.unproven) return unprovenPage(c);
  const chip = `${tile(c.logo, c.name)}<span>${c.name}</span><span class="plus">+</span><span class="us">${MARK}OpenPolsia</span>`;
  const faq = [...c.faq, ...SHARED_FAQ];
  const body = `
${hero({
  colors: c.colors,
  chip,
  h1: c.h1,
  bullets: c.bullets,
  ctas: addCta(c) + startFree,
  hint: c.hint,
  visual: heroMock({ client: c.name, logo: c.logo, ui: c.ui, ask: c.hero.ask, slug: c.hero.slug, domain: c.hero.domain })
})}
${section({ h2: `What you get in ${c.name}`, sub: "One connector: everything a small company runs on.", body: capStrip() })}
${section({
  id: "setup",
  h2: `Set up ${c.name} in 3 steps`,
  sub: "Connect, approve, ask. No API keys.",
  body: `${stepCards(c)}
    <p class="note"><a href="/help#connect">Stuck?</a></p>
    <div class="howto">
      <div class="card"><h3>Step by step</h3>${c.steps}</div>
      <div class="card"><h3>Good to know</h3>${c.more}</div>
    </div>`
})}
${section({ h2: `What to ask ${c.name}`, sub: c.usesSub, body: useCards(c.uses) })}
${section({ h2: "How it works", sub: "A connector, a sign-in, and your OK where it matters.", body: HOW_IT_WORKS })}
${section({
  h2: `What works in ${c.name}`,
  body: `<div class="tbl"><div class="tbl-scroll"><table><tr><th>What</th><th>In ${c.name}</th><th></th></tr>${c.works.map(([w, h, s]) => `<tr><td>${w}</td><td>${h}</td><td>${supportBadge(s)}</td></tr>`).join("")}</table></div></div>`
})}
${section({ h2: "Questions", body: faqBlock(faq) })}
${section({ h2: "Works with your other AI tools", sub: "The same companies in every client. One sign-in each.", body: clientCards(CLIENTS.filter((o) => o !== c)) + `<p class="note"><a href="/agents">All agents, compared</a></p>` })}
  <section class="band"><div class="wrap"><div><h2>Start free in ${c.name}</h2><p>Companies are free, small apps with code too; a saved card when you need email from apps, payments or a phone number.</p></div><div class="ctas">${addCta(c, "btn btn-ink")}<a class="btn btn-line" href="/pricing">Pricing</a></div></div></section>
  <div class="wrap"><p class="legal">${trademark(c.name, c.maker, c.formerly)}</p></div>`;
  return page({
    path: c.path,
    title: c.title,
    description: c.description,
    body,
   
    ld: [
      appLd(c.path, c.description),
      {
        "@type": "HowTo",
        name: `How to add OpenPolsia to ${c.name}`,
        totalTime: "PT2M",
        step: [
          { "@type": "HowToStep", name: "Connect", text: plain(c.connect.text) + " " + c.connect.box },
          { "@type": "HowToStep", name: "Approve", text: `Sign in with ${SIGN_IN_WAYS}, and allow ${c.name}.` },
          { "@type": "HowToStep", name: "Ask", text: plain(c.ask.prompt) }
        ]
      },
      faqLd(faq)
    ]
  });
}

function capabilityPage(k: Capability): string {
  const chip = `<span class="tile">${icon(k.ic)}</span><span>${k.name}</span><span class="plus">·</span><span class="us">${MARK}OpenPolsia</span>`;
  const floats =
    k.path === "/social"
      ? floatsOf((["linkedin", "x", "bluesky", "threads", "mastodon", "tiktok", "instagram", "facebook"] as const).map((n) => [NETWORK_LOGOS[n].logo, NETWORK_LOGOS[n].name]))
      : undefined;
  const rows = k.mock.rows.map(([ic, tool, what, state]) => [ic, tool, what, tool, state] as [string, string, string, string, "ok" | "wait"]);
  const networks =
    k.path === "/social"
      ? section({
          h2: "The networks",
          sub: "Live today, or built and waiting for the network's approval.",
          body: `<div class="clients">${NETWORK_STATUS.map(
            (n) =>
              `<div class="cl">${tile(NETWORK_LOGOS[n.id].logo, NETWORK_LOGOS[n.id].name)}<span><b>${NETWORK_LOGOS[n.id].name} ${
                n.status === "live" ? '<span class="tag">Live</span>' : '<span class="tag dim">Pending</span>'
              }</b><small>${n.note}</small></span></div>`
          ).join("")}</div>`
        })
      : "";
  const inbox =
    k.path === "/social"
      ? section({
          id: "inbox",
          h2: "Comments and DMs",
          sub: "Your AI reads what comes in and drafts each answer. It's sent when you approve the card.",
          body: `<div class="tbl"><div class="tbl-scroll"><table>${INBOX_NETWORKS.map(([n, what]) => `<tr><td>${n}</td><td>${what}</td></tr>`).join("")}</table></div></div><p class="note">Tools: <code>socialInbox</code>, <code>replySocial</code>. Instagram, Facebook, Threads, WhatsApp and Google reviews: coming soon, after the networks' approval.</p>`
        })
      : "";
  const services =
    k.path === "/email"
      ? section({
          id: "mcp-servers",
          h2: "Which email services have an MCP server?",
          sub: "With an MCP server, your AI can work in your account there. These seven have an official one that sends email. They differ in what else your AI can do.",
          body: `<div class="tbl"><div class="tbl-scroll"><table><tr><th>Service</th><th>A sending domain</th><th>Email that comes in</th><th>Connecting</th></tr>${EMAIL_MCP.map(
            ([name, url, domain, inbound, how]) => `<tr><td><a href="${url}" target="_blank" rel="noopener">${name}</a></td><td>${domain}</td><td>${inbound}</td><td>${how}</td></tr>`
          ).join("")}<tr><td>OpenPolsia (ours)</td><td>Buys one from the chat (not in ChatGPT), or uses yours; checks the DNS records. Email on it needs a saved card and auto-recharge or a monthly top-up</td><td>Reads it and drafts answers you approve</td><td>By URL, then sign in</td></tr></table></div></div>
    <p class="note"><b>Choose one of the seven</b> when software you run elsewhere sends the email, or when you send a lot: with us your AI sends up to 20 emails a day per company, 200 once you have paid. Newsletters and email from apps you host here have their own limits. <b>Choose OpenPolsia</b> when you also need the website, the domain and payments, and want one connector for all of it. We send through Resend ourselves.</p>
    <p class="legal">With every service, a domain only works once its DNS records are set where the domain lives. Read in each service's own pages and docs, ${EMAIL_MCP_CHECKED}; we didn't test their servers. Names are their owners' trademarks. OpenPolsia is not affiliated with or endorsed by them.</p>`
        })
      : "";
  const faq = [...k.faq, ...SHARED_FAQ];
  const body = `
${hero({
  colors: k.colors,
  chip,
  h1: k.h1,
  bullets: k.bullets,
  ctas: `<a class="btn btn-w" href="/agents">${icon("grid")}Add to your AI</a><a class="btn btn-o" href="/pricing">Pricing${icon("arrow")}</a>`,
  hint: "Free to start. Works in Claude, Grok Bot, ChatGPT and every other client on the agents page.",
  visual: heroMock({ client: "Your AI", logo: { mono: ["AI", "#2f5d46"] }, ui: OUR_UI, ask: k.mock.ask, rows, floats })
})}
${section({
  h2: "What your AI can do",
  body: `<div class="grid ${k.can.length % 3 ? "g2" : "g3"}">${k.can.map(([t, p, tools]) => `<div class="card use"><h3>${t}</h3><p>${p}</p><p class="tools">${tools.map((x) => `<code>${x}</code>`).join("")}</p></div>`).join("")}</div>`
})}
${networks}
${inbox}
${section({ h2: "Ask for it", sub: "In plain words, in any client.", body: useCards(k.asks) })}
${section({
  h2: "Plans and limits",
  body: `<div class="tbl"><div class="tbl-scroll"><table>${k.facts.map(([w, v]) => `<tr><td>${w}</td><td>${v}</td></tr>`).join("")}</table></div></div><p class="note">All plans: <a href="/pricing">pricing</a>. Every tool: <a href="/docs">docs</a>.</p>`
})}
${services}
${section({ h2: "How it works", sub: "A connector, a sign-in, and your OK where it matters.", body: HOW_IT_WORKS })}
${section({ h2: "Questions", body: faqBlock(faq) })}
${section({ h2: "In the AI you already use", body: clientCards(CLIENTS) })}
${section({ h2: "Everything else a company gets", body: capStrip() })}
  <section class="band"><div class="wrap"><div><h2>Add OpenPolsia to your AI</h2><p>${ONE_LINER}</p></div><div class="ctas"><a class="btn btn-ink" href="/agents">Pick your AI</a><a class="btn btn-line" href="/pricing">Pricing</a></div></div></section>`;
  return page({ path: k.path, title: k.title, description: k.description, body, ld: [appLd(k.path, k.description), faqLd(faq)] });
}

/** /agents' first three: the AIs we optimise for, in /start's order
 *  (first-run.ts INTERVIEW_AIS, then ChatGPT; pages/first-run-pages.ts
 *  interviewPageHTML). ChatGPT: our listing there. */
const TOP_AIS: { ref: string; line: string; cta: (c: ClientGuide) => string }[] = [
  {
    ref: "claude",
    line: "Web, desktop and phone. Its free plan works too.",
    cta: (c) => `<a class="btn btn-ink" href="${c.add!.href}" target="_blank" rel="noopener">${c.add!.label}</a><a class="gl" href="${c.path}">Steps</a>`
  },
  { ref: "grok-bot", line: "Runs on a schedule, also while you're away.", cta: (c) => `<a class="btn btn-ink" href="${c.path}">Add to ${c.name}</a>` },
  {
    ref: "chatgpt",
    line: `Listed there as ${CHATGPT_LISTING.name}. Press Connect and sign in.`,
    cta: (c) => `<a class="btn btn-ink" href="${c.add!.href}" target="_blank" rel="noopener">${c.add!.label}</a><a class="gl" href="${c.path}">Steps</a>`
  }
];
const TOP_CSS = `
.top3{margin-top:32px}
.top3.g3{grid-template-columns:repeat(3,minmax(0,1fr))}
@media (max-width:680px){.top3.g3{grid-template-columns:1fr}}
.top3 .btn-ink{color:var(--paper)}.top3 .btn-line{color:var(--ink)}
.top3 .card{display:flex;flex-direction:column;gap:14px;padding:28px}
.top3 .tile{width:64px;height:64px;border-radius:17px}.top3 .tile .logo{width:34px;height:34px}
.top3 h2{font-size:28px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.top3 p{font-size:16px;flex:1}
.top3 .acts{display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.top3 .gl{color:var(--forest);font-weight:600}
`;

/** /agents: the three AIs we optimise for as big cards, every other client
 *  as a logo and its name below */
function agentsPage(): string {
  const n = CLIENTS.length;
  const top = TOP_AIS.map((t) => ({ ...t, c: CLIENTS.find((c) => c.ref === t.ref)! }));
  const rest = CLIENTS.filter((c) => !top.some((t) => t.c === c));
  const names = top.map((t) => t.c.name).join(", ");
  const faq: [string, string][] = [
    ["Do I need an account per AI?", "No. Sign in with the same email address in each client, and it reaches the same companies."],
    ["Which clients show the views?", `The overview and approvals views (MCP Apps) show in ${CLIENTS.filter((c) => c.apps === "yes").map((c) => c.name).join(", ")}; partly in ${CLIENTS.filter((c) => c.apps === "part").map((c) => c.name).join(", ")}. Elsewhere the same answers come as text.`],
    ["My AI isn't listed", "Any MCP client that adds a remote server (Streamable HTTP) and signs in with OAuth works: dynamic client registration or a Client ID Metadata Document. Use the URL above."],
    ["Can I use two clients at once?", "Yes. Claude in the browser and Cursor on your laptop work on the same company."],
    ["Which email services have an MCP server?", 'Resend, MailerSend, Sidemail, Elastic Email, Mailtrap, Mailgun and Postmark each have their own. <a href="/email#mcp-servers">What an AI can do with each</a>.']
  ];
  const body = `
  <section class="sec"><div class="wrap">
    <h1>Add OpenPolsia to your AI</h1>
    <p class="sec-sub">One connector for ${names} and ${n - top.length} other AIs. Your AI builds your website, puts it on your domain, sets up its email and takes payments.</p>
    <div class="grid g3 top3">${top
      .map(
        ({ c, line, cta }) =>
          `<div class="card">${tile(c.logo, c.name)}<h2>${c.name}</h2><p>${line}</p><div class="acts">${cta(c)}</div></div>`
      )
      .join("")}</div>
  </div></section>
${section({ id: "clients", h2: "Other AIs", body: logoGrid(rest) })}
${section({
  h2: "Any other MCP client",
  sub: "Streamable HTTP with OAuth, at one URL.",
  body: `<div class="howto"><div class="card"><h3>The server URL</h3>${copyBox("MCP server", MCP_URL)}</div><div class="card"><h3>What the client needs</h3><ul><li>A remote MCP server by URL (Streamable HTTP)</li><li>OAuth sign-in: dynamic client registration or a Client ID Metadata Document</li><li>A browser for the sign-in</li></ul></div></div>`
})}
${section({ h2: "Questions", body: faqBlock(faq) })}
  <div class="wrap"><p class="legal">Client names and logos are their owners' trademarks, shown only to say OpenPolsia works with them. OpenPolsia is not affiliated with or endorsed by them.</p></div>`;
  const listed = [...top.map((t) => t.c), ...rest];
  return page({
    path: "/agents",
    title: `OpenPolsia in your AI: ${names} and more`,
    description: `How to add OpenPolsia to ${names} and ${n - top.length} more AI clients. One connector for your website, email, domain and Stripe.`,
    body,
   
    css: TOP_CSS,
    ld: [appLd("/agents", ONE_LINER), { "@type": "ItemList", itemListElement: listed.map((c, i) => ({ "@type": "ListItem", position: i + 1, name: `OpenPolsia for ${c.name}`, url: `${SITE}${c.path}` })) }, faqLd(faq)]
  });
}

/** /features: every capability page on one small page (the landing
 *  page's "More info") */
function featuresPage(): string {
  const body = `
  <section class="sec"><div class="wrap">
    <h1>What your AI gets</h1>
    <p class="sec-sub">One connector: everything a small company runs on.</p>
    ${capStrip()}
    <div class="prose"><ul>
      <li>Comments and DMs: your AI drafts each answer, you approve it. <a href="/social#inbox">Social</a></li>
      <li>Traffic rules: block bots by header, user agent, country, path or IP, before your app runs. <a href="/website">Website</a></li>
      <li>Moves: an app and its data to another company, big ones in the background. <a href="/website">Website</a></li>
    </ul></div>
    <p class="note">In Claude, Grok Bot, ChatGPT and more: <a href="/agents">all AI clients</a>. Every tool: <a href="/docs">docs</a>.</p>
  </div></section>`;
  const description = "What OpenPolsia gives your AI: website and apps, email, a newsletter, your own domain, Stripe payments, social posts and booking.";
  return page({ path: "/features", title: "What OpenPolsia gives your AI: website, email, domain, Stripe, social", description, body, ld: [appLd("/features", description)] });
}

/** /phone: run it from a phone. Text it (Poke, Pally), talk to it (the
 *  Claude app), or use another app: the clients the start flow offers on a
 *  phone (clients.ts phone). Facts and sources: research/phone-assistants.md (Firmkit company files)
 *  (7 Dec 2026), checked again on 13 Dec 2026. */
function phonePage(): string {
  const faq: [string, string][] = [
    ["Do I need a computer?", `No. Connect it, sign in with ${SIGN_IN_WAYS}, and run it all from your phone.`],
    ["Which is easiest?", "Poke: one tap fills in its form. Pally: you send it one message. Then you text what you want."],
    ["Can I add it to ChatGPT on my phone?", 'We haven\'t tried that yet. Connect it on a computer: <a href="/chatgpt">how</a>.'],
    ["Is it the same company everywhere?", "Yes. One sign-in reaches all your companies, from your phone or a computer."]
  ];
  const first = ["/poke", "/pally", "/claude"];
  const pick = (...paths: string[]) => paths.map((p) => CLIENTS.find((c) => c.path === p)).filter((c): c is ClientGuide => !!c);
  const body = `
  <section class="sec plain"><div class="wrap">
    <h1>Run your company from your phone</h1>
    <p class="sec-sub">No computer needed. Pick how you like to talk to it.</p>
    <h2>Text it</h2>
    <p>Poke or Pally: iMessage, WhatsApp or Telegram.</p>
    ${clientCards(pick("/poke", "/pally"))}
    <h2>Talk to it</h2>
    <p>The Claude app: add it once in your phone's browser, then it's in the iOS and Android app. The Free plan has one custom connector. Some people report that voice mode on an iPhone misses custom connectors; typing works.</p>
    <p><a class="btn btn-ink" href="${esc(claudeAddUrl("claude"))}" target="_blank" rel="noopener">Add to Claude</a></p>
    ${clientCards(pick("/claude"))}
    <h2>In another app</h2>
    <p>Grok: in its app, under Settings → Connectors. Gemini: in your phone's browser, US only for now. Raycast: iPhone only, with Raycast Pro.</p>
    ${clientCards(CLIENTS.filter((c) => c.phone && !first.includes(c.path)))}
    <p class="note">Every other AI, ChatGPT too, is added on a computer: <a href="/agents">all clients</a>. Rather talk it through? <a href="/call">A free 20-minute call with Jan</a>, who makes OpenPolsia.</p>
  </div></section>
${section({ h2: "Questions", body: faqBlock(faq) })}`;
  const description = "Run your company from your phone: text it through Poke or Pally, talk to it in the Claude app, or use Grok or Gemini. Website, email, payments and your own domain.";
  return page({ path: "/phone", title: "OpenPolsia on your phone: run your company by text or voice", description, body, ld: [appLd("/phone", description), faqLd(faq)] });
}

/** Path → page, served through brandText like the pages in public/ */
export const GUIDE_PAGES: Record<string, string> = {
  "/agents": agentsPage(),
  ...Object.fromEntries(CLIENTS.map((c) => [c.path, clientPage(c)])),
  ...Object.fromEntries(CAPABILITIES.map((k) => [k.path, capabilityPage(k)])),
  "/features": featuresPage(),
  "/phone": phonePage(),
  // "Where are you stuck?": the stops, with the fix per AI and a text for an admin (help.ts)
  "/help": helpPage(),
  // OpenPolsia next to Polsia, NanoCorp, Foundable, Cofounder, Lovable and Base44, for who searches them (alternatives.ts)
  ...alternativesPages(),
  // "Can Claude build my website, put it on my domain and take payments?": three ways, two without us (claude-website.ts)
  "/can-claude-build-a-website": claudeWebsitePage(),
  // The same question for ChatGPT, which has its own host (chatgpt-website.ts)
  "/can-chatgpt-build-a-website": chatgptWebsitePage(),
  // And for Grok, which hosts too; xAI's announcement mentions no payments (grok-website.ts)
  "/can-grok-build-a-website": grokWebsitePage(),
  // Who may have a .si and what it costs here (si-domain.ts)
  "/si-domain": siDomainPage(),
  // What it doesn't do yet, and the MCP servers to add for it (works-with.ts)
  "/works-with": worksWithPage(),
  // Each capability next to the product founders use otherwise (compare.ts)
  "/capabilities": capabilitiesPage(),
  // Moving Workers from your own Cloudflare account: comparison and steps (cloudflare.ts)
  "/cloudflare": cloudflarePage(),
  // For AI agencies: host what they build for clients, the handover, the builder share (for-ai-agencies.ts)
  "/for/ai-agencies": forAiAgenciesPage(),
  // For organisations of 50 to 200 people: one company brain for every colleague's AI (for-teams.ts)
  "/for/teams": forTeamsPage(),
  // An AI agency as co-founder: they bring the customers, we the platform (cofounder.ts)
  "/cofounder": cofounderPage()
};

/** The audience pages taken down on 24 Dec 2026 (Firmkit downscales: only
 *  /for/teams and /for/ai-agencies are left). Each is a 301 below, and no
 *  page links one (scripts/check.mjs removed-pages). */
export const REMOVED_FOR_PAGES = ["/for/smb", "/for/social-media", "/for/seo", "/for/website", "/for/hiring", "/for/makers", "/for/agencies", "/for/google"] as const;

/** Old addresses of a guide: a 301 to the page that took its place
 *  (worker.ts). Not in GUIDE_PAGES, so not in the sitemap. */
export const GUIDE_REDIRECTS: Record<string, string> = {
  // The older Polsia comparison; /alternatives/polsia has what was still true
  "/vs/polsia": "/alternatives/polsia",
  // "vs doing it yourself": taken down (15 Dec 2026); the alternatives say it better
  "/vs/diy": "/alternatives",
  // For AI agencies now (15 Dec 2026): the page moved with its audience
  "/for/agencies": "/for/ai-agencies",
  // The other removed audience pages, and /mkb that pointed at one: the home
  // page (query strings kept: worker.ts)
  "/mkb": "/",
  ...Object.fromEntries(REMOVED_FOR_PAGES.filter((p) => p !== "/for/agencies").map((p) => [p, "/"]))
};

/** Every page of the brand sites for search engines: the static pages in
 *  public/, the guides and the blog */
export const SITE_PATHS: string[] = [...LANG_CODES.map(landingPath), "/pricing", "/docs", "/docs/google-workspace-mail", "/docs/microsoft-365-mail", "/terms", "/privacy", "/security", "/dpa", "/domain-data", ...Object.keys(GUIDE_PAGES), ...BLOG_PATHS];

/** Where security reports go (security.txt, public/security.html): the
 *  support address the terms name for abuse reports, then the owner's.
 *  No separate security mailbox exists. */
export const SECURITY_CONTACTS = ["mailto:support@firmkit.ai", "mailto:jan@wilmake.com"];
/** security.txt's Expires (RFC 9116: at most a year ahead). Renew it, and
 *  re-read the file, before this date: the trust check fails after it. */
export const SECURITY_TXT_EXPIRES = "2027-12-08T00:00:00.000Z";

/** /.well-known/security.txt of a brand's site (https://<siteDomain>) */
export function securityTxt(origin: string): string {
  return [
    ...SECURITY_CONTACTS.map((c) => `Contact: ${c}`),
    `Expires: ${SECURITY_TXT_EXPIRES}`,
    `Policy: ${origin}/security`,
    "Preferred-Languages: en, nl",
    `Canonical: ${origin}/.well-known/security.txt`,
    ""
  ].join("\n");
}

/** /sitemap.xml, the same on every brand host: every public page on
 *  SEO_HOME (site-seo.ts), with the day its page last changed where known
 *  (site_page, kept by the daily cron: site-pages.ts; before that a post's
 *  date). */
export function sitemapXml(lastmod: Record<string, string> = {}): string {
  const day = (p: string) => lastmod[p] || POSTS.find((x) => `/blog/${x.slug}` === p)?.meta.date;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${SITE_PATHS.map((p) => `  <url><loc>${SEO_HOME}${p}</loc>${day(p) ? `<lastmod>${day(p)}</lastmod>` : ""}</url>`).join("\n")}\n</urlset>\n`;
}

/** /llms.txt of a brand's site: for an agent that hears the name and looks
 *  us up. The server's address on this brand's site and how to connect; the
 *  pages on SEO_HOME, like every page's canonical (site-seo.ts). The front
 *  page has few words, and few agents try /mcp by themselves. */
export function llmsTxt(origin: string, claudeTeams = false): string {
  const brand = brandOfHost(new URL(origin).hostname);
  const connect = brandText(
    `# OpenPolsia

> The company MCP: your AI starts and runs a company with you. Website, apps, email, domain, customers and payments, from the AI you already use.

## Connect

- MCP server: https://openpolsia.com/mcp
- Transport: Streamable HTTP. Sign-in: OAuth in the browser (the client registers itself; no API key).
- It acts for the person who signs in. Ask them before you add it.
- New here? Interview the person first (a 7-day plan, no connector needed): https://openpolsia.com/start.md
`,
    brand
  );
  return `${connect}- Steps for each AI: ${SEO_HOME}/agents

## More

- Prices: ${SEO_HOME}/pricing
- Docs: ${SEO_HOME}/docs
${claudeTeams ? `- Claude Team or Enterprise: let your colleagues into your company without a sign-in: ${SEO_HOME}/docs#claude-team\n` : ""}- Stuck, or an admin has to allow it: ${SEO_HOME}/help
- Compared with Polsia, NanoCorp, Foundable, Cofounder, Lovable and Base44: ${SEO_HOME}/alternatives
- Security: ${SEO_HOME}/security
- Moving from Cloudflare: ${SEO_HOME}/cloudflare
- Source: ${REPO_URL}
`;
}

/** /robots.txt, the same on every brand host: everything but the signed-in
 *  and API paths (/start.md, the interview founders' AIs read, is public,
 *  and so is a founder's own /start/<code>.md: first-run.ts; Claude-User
 *  honours robots.txt, and the longer Allow wins over Disallow: /start, RFC
 *  9309; no "$": the link carries ?v=, and a rule is matched against the
 *  path with its query), and where the sitemap is (on SEO_HOME) */
export function robotsTxt(): string {
  return `User-agent: *\nAllow: /\nAllow: /start.md\nAllow: /start-*.md\nAllow: /start/*.md\nDisallow: /dashboard\nDisallow: /api/\nDisallow: /oauth/\nDisallow: /connect\nDisallow: /start\n\nSitemap: ${SEO_HOME}/sitemap.xml\n`;
}
