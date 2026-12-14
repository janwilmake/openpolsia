// The guides: one page per AI client (/claude, /cursor, ...: clients.ts),
// one per thing a company gets (/website, /email, ...: capabilities.ts),
// /agents listing the clients, and the comparisons (/vs/polsia, /vs/diy).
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

import { BRANDS, brandOfHost, brandText } from "../brand";
import { LANG_CODES, landingPath } from "../strings";
import { CAPABILITIES, NETWORK_STATUS, type Capability } from "./capabilities";
import { CLIENTS, USES, type ClientGuide, type Support } from "./clients";
import {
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
  type ClientUi,
  type FooterLinks
} from "./site-kit";
import { worksWithPage } from "./works-with";
import { capabilitiesPage } from "./compare";
import { cloudflarePage } from "./cloudflare";
import { mkbPage } from "./mkb";
import { forSmbPage } from "./for-smb";
import { forAgenciesPage } from "./for-agencies";
import { cofounderPage } from "./cofounder";
import { BLOG_PATHS, POSTS } from "./blog-posts";
import { SEO_HOME } from "../site-seo";

export { CLIENTS as CLIENT_GUIDES, CAPABILITIES };
export type { ClientGuide };

export const FOOTER: FooterLinks = {
  clients: CLIENTS.map((c) => ({ path: c.path, name: c.name })),
  capabilities: CAPABILITIES.map((c) => ({ path: c.path, name: c.name }))
};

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

function capStrip(): string {
  const nets = NETWORK_STATUS.map((n) => `<span class="tile${n.status === "live" ? "" : " soon"}" title="${NETWORK_LOGOS[n.id].name}">${logo(NETWORK_LOGOS[n.id].logo, NETWORK_LOGOS[n.id].name)}</span>`).join("");
  return `${capGrid()}
    <div class="netrow">${nets}<small>Posts to LinkedIn, X, Bluesky, Threads, Mastodon, Telegram and Discord today. <a href="/social">All networks</a></small></div>`;
}

const HOW_IT_WORKS = `<div class="grid g3 hiw">
      <div class="card"><span class="cap-ic">${icon("plug")}</span><h3>One connector</h3><p>One URL gives your AI the website, email, domain, Stripe, social posts and files. Nothing to host yourself.</p></div>
      <div class="card"><span class="cap-ic">${icon("lock")}</span><h3>Sign in, no keys</h3><p>OAuth: you sign in with Google and allow the client. One connection reaches all your companies; revoke it any time.</p></div>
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

const SHARED_FAQ: [string, string][] = [["Is OpenPolsia open source?", 'Yes: AGPL-3.0, <a href="https://github.com/janwilmake/openpolsia">on GitHub</a>.']];

const trademark = (name: string, maker: string) =>
  `${name} is a product of ${maker}. Named here only to say OpenPolsia works with it; OpenPolsia is not affiliated with or endorsed by ${maker}.`;

/** Connect / Approve / Ask for a client; `box` replaces step 1's copy box
 *  (the landing page shows the plain URL its own button adds) */
export function stepCards(c: ClientGuide, box: { label: string; text: string } = { label: c.connect.label, text: c.connect.box }): string {
  return `<div class="steps">
      <div class="card step"><div class="step-h"><span class="num">1</span>Connect<span class="badge">${icon("clock")}about a minute</span></div>
        <h3>${c.add ? c.add.label : "Add the connector"}</h3><p>${c.connect.text}</p>${copyBox(box.label, box.text)}</div>
      <div class="card step"><div class="step-h"><span class="num">2</span>Approve<span class="badge">${icon("clock")}30 seconds</span></div>
        <h3>Sign in and allow</h3><p>Sign in with Google and allow ${c.name}. One connection reaches all your companies.</p>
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
  return page({ path: c.path, title: c.title, description: c.description, body, footer: FOOTER, ld: [appLd(c.path, c.description), faqLd(c.faq)] });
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
  <section class="band"><div class="wrap"><div><h2>Start free in ${c.name}</h2><p>Companies are free; a saved card when you need apps with code, payments or a phone number.</p></div><div class="ctas">${addCta(c, "btn btn-ink")}<a class="btn btn-line" href="/pricing">Pricing</a></div></div></section>
  <div class="wrap"><p class="legal">${trademark(c.name, c.maker)}</p></div>`;
  return page({
    path: c.path,
    title: c.title,
    description: c.description,
    body,
    footer: FOOTER,
    ld: [
      appLd(c.path, c.description),
      {
        "@type": "HowTo",
        name: `How to add OpenPolsia to ${c.name}`,
        totalTime: "PT2M",
        step: [
          { "@type": "HowToStep", name: "Connect", text: plain(c.connect.text) + " " + c.connect.box },
          { "@type": "HowToStep", name: "Approve", text: `Sign in with Google and allow ${c.name}.` },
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
  const faq = [...k.faq, ...SHARED_FAQ];
  const body = `
${hero({
  colors: k.colors,
  chip,
  h1: k.h1,
  bullets: k.bullets,
  ctas: `<a class="btn btn-w" href="/agents">${icon("grid")}Add to your AI</a><a class="btn btn-o" href="/pricing">Pricing${icon("arrow")}</a>`,
  hint: "Free to start. Works in Claude, ChatGPT, Cursor and every other client on the agents page.",
  visual: heroMock({ client: "Your AI", logo: { mono: ["AI", "#2f5d46"] }, ui: OUR_UI, ask: k.mock.ask, rows, floats })
})}
${section({
  h2: "What your AI can do",
  body: `<div class="grid ${k.can.length % 3 ? "g2" : "g3"}">${k.can.map(([t, p, tools]) => `<div class="card use"><h3>${t}</h3><p>${p}</p><p class="tools">${tools.map((x) => `<code>${x}</code>`).join("")}</p></div>`).join("")}</div>`
})}
${networks}
${section({ h2: "Ask for it", sub: "In plain words, in any client.", body: useCards(k.asks) })}
${section({
  h2: "Plans and limits",
  body: `<div class="tbl"><div class="tbl-scroll"><table>${k.facts.map(([w, v]) => `<tr><td>${w}</td><td>${v}</td></tr>`).join("")}</table></div></div><p class="note">All plans: <a href="/pricing">pricing</a>. Every tool: <a href="/docs">docs</a>.</p>`
})}
${section({ h2: "How it works", sub: "A connector, a sign-in, and your OK where it matters.", body: HOW_IT_WORKS })}
${section({ h2: "Questions", body: faqBlock(faq) })}
${section({ h2: "In the AI you already use", body: clientCards(CLIENTS) })}
${section({ h2: "Everything else a company gets", body: capStrip() })}
  <section class="band"><div class="wrap"><div><h2>Add OpenPolsia to your AI</h2><p>${ONE_LINER}</p></div><div class="ctas"><a class="btn btn-ink" href="/agents">Pick your AI</a><a class="btn btn-line" href="/pricing">Pricing</a></div></div></section>`;
  return page({ path: k.path, title: k.title, description: k.description, body, footer: FOOTER, ld: [appLd(k.path, k.description), faqLd(faq)] });
}

/** /agents: every client as a card and in one table */
function agentsPage(): string {
  const n = CLIENTS.length;
  // One tile per logo (Claude, Claude Code and Cowork share one)
  const seen = new Set<string>();
  const ring = CLIENTS.filter((c) => {
    const key = JSON.stringify(c.logo);
    return !seen.has(key) && !!seen.add(key);
  })
    .slice(0, 14)
    .map((c, i, a) => {
      const t = (i / a.length) * Math.PI * 2 - Math.PI / 2;
      const r = i % 2 ? 36 : 46;
      return `<span class="fl" style="left:${(50 + r * Math.cos(t)).toFixed(1)}%;top:${(50 + r * Math.sin(t)).toFixed(1)}%;--d:${4 + (i % 3)}s;--dl:-${(i * 0.6).toFixed(1)}s" title="${c.name}">${logo(c.logo)}</span>`;
    })
    .join("");
  const faq: [string, string][] = [
    ["Do I need an account per AI?", "No. Each client signs in with the same Google account and reaches the same companies."],
    ["Which clients show the views?", `The overview and approvals views (MCP Apps) show in ${CLIENTS.filter((c) => c.apps === "yes").map((c) => c.name).join(", ")}; partly in ${CLIENTS.filter((c) => c.apps === "part").map((c) => c.name).join(", ")}. Elsewhere the same answers come as text.`],
    ["My AI isn't listed", "Any MCP client that adds a remote server (Streamable HTTP) and signs in with OAuth works: dynamic client registration or a Client ID Metadata Document. Use the URL above."],
    ["Can I use two clients at once?", "Yes. Claude in the browser and Cursor on your laptop work on the same company."]
  ];
  const body = `
${hero({
  colors: ["#9ad3b4", "#2f5d46", "#0b1711"],
  chip: `<span class="us">${MARK}OpenPolsia for AI agents</span>`,
  h1: "Add OpenPolsia to the AI you already use",
  bullets: [`${n} guides: chat apps, coding agents, terminals`, "One URL, OAuth sign-in, no API keys", "The same companies in every client"],
  ctas: `${copyCta(MCP_URL)}<a class="btn btn-o" href="#clients">Pick your AI${icon("arrow")}</a>`,
  hint: "Free to start. Streamable HTTP with OAuth.",
  visual: `<div class="visual cloud" aria-hidden="true"><div class="cloud-core">${MARK}</div>${ring}</div>`
})}
${section({ id: "clients", h2: "Pick your AI", body: logoGrid(CLIENTS) })}
${section({
  h2: "All clients, side by side",
  body: `<div class="tbl"><div class="tbl-scroll"><table><tr><th>Client</th><th>Made by</th><th>How it connects</th><th>Sign-in</th><th>Views</th><th>Guide</th></tr>${CLIENTS.map(
    (c) => `<tr><td><span class="cli">${tile(c.logo, c.name)}${c.name}</span></td><td>${c.maker}</td><td>${c.connects}</td><td>${c.auth}</td><td>${supportBadge(c.apps)}</td><td><a href="${c.path}">${c.name} guide</a></td></tr>`
  ).join("")}</table></div></div>`
})}
${section({
  h2: "Any other MCP client",
  sub: "Streamable HTTP with OAuth, at one URL.",
  body: `<div class="howto"><div class="card"><h3>The server URL</h3>${copyBox("MCP server", MCP_URL)}<p class="note">${ONE_LINER}</p></div><div class="card"><h3>What the client needs</h3><ul><li>A remote MCP server by URL (Streamable HTTP)</li><li>OAuth sign-in: dynamic client registration or a Client ID Metadata Document</li><li>A browser for the sign-in</li></ul></div></div>`
})}
${section({ h2: "What every client gets", body: capStrip() })}
${section({ h2: "Questions", body: faqBlock(faq) })}
${section({
  h2: "Compare",
  body: `<div class="grid g2"><a class="cap" href="/vs/polsia"><span class="cap-ic">${icon("arrow")}</span><span><b>OpenPolsia vs Polsia</b><small>Your AI drives, open source</small></span></a><a class="cap" href="/vs/diy"><span class="cap-ic">${icon("arrow")}</span><span><b>OpenPolsia vs doing it yourself</b><small>One connector instead of six services</small></span></a></div>`
})}
  <div class="wrap"><p class="legal">Client names and logos are their owners' trademarks, shown only to say OpenPolsia works with them. OpenPolsia is not affiliated with or endorsed by them.</p></div>`;
  return page({
    path: "/agents",
    title: "OpenPolsia in your AI: Claude, ChatGPT, Cursor, Copilot and more",
    description: `How to add OpenPolsia to ${CLIENTS.slice(0, 6).map((c) => c.name).join(", ")} and ${n - 6} more AI clients. One connector for your website, email, domain and Stripe.`,
    body,
    footer: FOOTER,
    ld: [appLd("/agents", ONE_LINER), { "@type": "ItemList", itemListElement: CLIENTS.map((c, i) => ({ "@type": "ListItem", position: i + 1, name: `OpenPolsia for ${c.name}`, url: `${SITE}${c.path}` })) }, faqLd(faq)]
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
    <p class="note">In Claude, ChatGPT, Cursor and more: <a href="/agents">all AI clients</a>. Every tool: <a href="/docs">docs</a>.</p>
  </div></section>`;
  const description = "What OpenPolsia gives your AI: website and apps, email, a newsletter, your own domain, Stripe payments, social posts and booking.";
  return page({ path: "/features", title: "What OpenPolsia gives your AI: website, email, domain, Stripe, social", description, body, footer: FOOTER, ld: [appLd("/features", description)] });
}

/** /phone: run it from a phone. Text it (Poke, Pally), talk to it (the
 *  Claude app), or use another app: the clients the start flow offers on a
 *  phone (clients.ts phone). Facts and sources: research/phone-assistants.md
 *  (7 Dec 2026), checked again on 13 Dec 2026. */
function phonePage(): string {
  const faq: [string, string][] = [
    ["Do I need a computer?", "No. Connect it, sign in with Google and run it all from your phone."],
    ["Which is easiest?", "Poke: one tap fills in its form. Pally: you send it one message. Then you text what you want."],
    ["Can I add it to ChatGPT on my phone?", "No. OpenAI says custom MCP servers are added on the web only, and only for Business, Enterprise and Edu for sure. Open OpenPolsia on a computer for that."],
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
  return page({ path: "/phone", title: "OpenPolsia on your phone: run your company by text or voice", description, body, footer: FOOTER, ld: [appLd("/phone", description), faqLd(faq)] });
}

/** A comparison page: a small hero and the text */
function comparePage(o: { path: string; title: string; description: string; h1: string; bullets: [string, string, string]; body: string }): string {
  const body = `
${hero({
  colors: ["#9ad3b4", "#2f5d46", "#0b1711"],
  chip: `<span class="us">${MARK}OpenPolsia</span><span class="plus">·</span><span>Compare</span>`,
  h1: o.h1,
  bullets: o.bullets,
  ctas: `<a class="btn btn-w" href="/agents">${icon("grid")}Add to your AI</a><a class="btn btn-o" href="/pricing">Pricing${icon("arrow")}</a>`,
  visual: ""
})}
  <section class="sec"><div class="wrap prose">${o.body}</div></section>`;
  return page({ path: o.path, title: o.title, description: o.description, body, footer: FOOTER, ld: [appLd(o.path, o.description)] });
}

// Polsia's facts: polsia.com and its terms (polsia.com/terms), read
// 6 Dec 2026; polsia.com/changelog, read 6 Dec 2026 (TikTok 3 Sep,
// Instagram 7 Sep, Facebook Pages 16 Sep, Pinterest 21 Sep, landing page
// design 15 Oct, domains 21 Oct, payments test mode 10 Nov); Polsia's
// dashboard widget list, seen 6 Dec 2026 (LinkedIn, Media, Cold Outreach,
// Google Business, Meta Ads). Details: research/polsia-comparison.md. Our
// networks: NETWORK_STATUS in capabilities.ts. Name used only to say what we
// compare with (nominative), no logo; facts with their source, no price we
// couldn't find on their site.
const vsPolsia = comparePage({
  path: "/vs/polsia",
  title: "OpenPolsia vs Polsia: the open-source Polsia alternative",
  description: `OpenPolsia is the open-source Polsia alternative: your own AI runs the company with you. ${ONE_LINER}`,
  h1: "OpenPolsia vs Polsia",
  bullets: ["Your own AI drives, not ours", "Open source, AGPL-3.0", "Every live Stripe write waits for your click"],
  body: `
    <div class="tbl"><div class="tbl-scroll"><table>
      <tr><th></th><th>Polsia</th><th>OpenPolsia</th></tr>
      <tr><td>Who does the work</td><td>Polsia's own AI, also on schedules (ads, outbound email)</td><td>Your own AI assistant, when you ask, and once a day for the ideas it emails you. We run no AI</td></tr>
      <tr><td>Start</td><td>Free to start, no card</td><td>Free companies; usage above {{FREE_ALLOWANCE_USD}} a month at cost + 10% (<a href="/pricing">pricing</a>)</td></tr>
      <tr><td>Fee on sales</td><td>3% of customer payments, plus Stripe's fees</td><td><!--if:brackets-->By monthly revenue: 20% of the first €100, 10% up to €1,000, 7.5% up to €10,000, 5% above. Stripe's fees included<!--/if:brackets--><!--if:flat-->10% of each payment (at least €0.30), Stripe's fees included. Selling more than $10,000 a month? <a href="mailto:support@firmkit.ai">Talk to us</a> for a lower rate<!--/if:flat--></td></tr>
      <tr><td>Payouts</td><td>To a Stripe Connect Express account, after a 31-day settlement period</td><td>Each company has its own Stripe account in your name; Stripe pays out to your bank</td></tr>
      <tr><td>Ads</td><td>Runs ads from a shared account; 20% fee on ad spend. Meta Ads: campaigns, budgets, creatives</td><td>No ads</td></tr>
      <tr><td>Website</td><td>yourcompany.polsia.app</td><td>name.openpolsia.app, or your own domain</td></tr>
      <tr><td>Landing page design</td><td>From your idea and real-world reference designs, motion, screenshot checks; new companies</td><td>A design direction from your idea, motion, screenshot checks on desktop and phone before it goes live</td></tr>
      <tr><td>Domains</td><td>Buy one through Polsia; DNS, key dates, transfer out</td><td>Connect a domain you own. Buying one here: not yet</td></tr>
      <tr><td>Social networks</td><td>X, LinkedIn, Instagram, Facebook Pages, TikTok, YouTube Shorts, Pinterest</td><td>LinkedIn, X, Bluesky, Threads, Mastodon, Telegram, Discord. Waiting on the networks' review: Instagram, Facebook Pages, LinkedIn pages, TikTok, YouTube, Pinterest (<a href="/social">status</a>)</td></tr>
      <tr><td>Posting</td><td>Once, or on your cadence: daily, weekdays, weekly</td><td>Every post waits for your yes; a scheduled week can be approved in one sitting</td></tr>
      <tr><td>Images and video</td><td>Made for every channel</td><td>Your own, dropped in the chat or uploaded by link, posted with the post (images on X, LinkedIn and Bluesky too); none generated</td></tr>
      <tr><td>Cold outreach</td><td>Finds prospects and emails them; replies to your inbox</td><td>Your AI finds business prospects and writes each email; you send it from your own mailbox, through your own Google or Microsoft connection. Not from our servers</td></tr>
      <tr><td>Google Business</td><td>Local search visibility and reviews, an action plan</td><td>Not yet</td></tr>
      <tr><td>Payments test mode</td><td>Since 10 Nov 2026, with a test card</td><td>Test mode in every preview</td></tr>
      <tr><td>Your input</td><td>Licensed to Polsia, also to train and improve its AI models</td><td>Yours. Your assistant's provider's terms apply to your chats</td></tr>
      <tr><td>Live money</td><td>Within the budgets and permissions you set</td><td>Every live Stripe write waits for your click</td></tr>
    </table></div></div>
    <h2 style="margin-top:48px">Which one</h2>
    <ul>
      <li><strong>Polsia</strong> if you want an AI that works on the company without you, ads included.</li>
      <li><strong>OpenPolsia</strong> if you already use Claude, ChatGPT or Cursor and want to drive, with code you can read (<a href="https://github.com/janwilmake/openpolsia">AGPL-3.0, on GitHub</a>).</li>
    </ul>
    <p class="legal">Polsia's side is from <a href="https://polsia.com">polsia.com</a>, its <a href="https://polsia.com/terms">terms</a> and <a href="https://polsia.com/changelog">changelog</a>, read on 6 December 2026, and its dashboard, seen the same day; check them for changes. Polsia is a trademark of Polsia, Inc. OpenPolsia is not affiliated with Polsia, Inc.</p>`
});

const vsDiy = comparePage({
  path: "/vs/diy",
  title: "OpenPolsia vs doing it yourself: hosting, domain, email, Stripe, analytics",
  description: `Hosting, a database, a domain, email, Stripe and analytics, stitched by hand, or one connector. ${ONE_LINER}`,
  h1: "OpenPolsia vs doing it yourself",
  bullets: ["One connector instead of six services", "One sign-in, no keys in the chat", "Do it yourself when you outgrow it"],
  body: `
    <p>Doing it yourself: an account, keys and a bill for each service, then wiring them together. With OpenPolsia: one connector, one sign-in.</p>
    <div class="tbl"><div class="tbl-scroll"><table>
      <tr><th></th><th>Yourself</th><th>OpenPolsia</th></tr>
      <tr><td>Hosting</td><td>Pick a host, set up deploys</td><td>Preview, test, live, rollback</td></tr>
      <tr><td>Database</td><td>A database service, connection strings, backups</td><td>Each app has its own, with restore (with a saved card)</td></tr>
      <tr><td>Domain</td><td>DNS records and SSL by hand</td><td>Connect with Cloudflare or a few records; free SSL</td></tr>
      <tr><td>Email</td><td>A mail provider, SPF, DKIM and DMARC records, an inbox</td><td>name@openpolsia.app from day one; your own domain with a saved card</td></tr>
      <tr><td>Payments</td><td>A Stripe account, keys and webhooks in your app</td><td>A Stripe account per company, test mode, live writes wait for your click</td></tr>
      <tr><td>Analytics</td><td>A script, often a cookie banner</td><td>Cookie-free visitor stats, sign-ups and revenue</td></tr>
      <tr><td>Secrets</td><td>Keys in each host's settings</td><td>By a one-time link, never in the chat</td></tr>
      <tr><td>Your AI</td><td>Needs each service's CLI, keys or connector</td><td>One connector for all of it</td></tr>
      <tr><td>Cost</td><td>Each service's own plan</td><td>Free companies; usage at cost + 10% above {{FREE_ALLOWANCE_USD}} a month, plus a fee on sales (<a href="/pricing">pricing</a>)</td></tr>
    </table></div></div>
    <h2 style="margin-top:48px">Do it yourself when</h2>
    <ul>
      <li>you need a stack or provider of your own choosing;</li>
      <li>you outgrow the limits: 10 apps, 20 emails a day per company (200 once you have paid);</li>
      <li>you want no fee on your sales.</li>
    </ul>
    <p>Otherwise: <a href="/agents">add OpenPolsia to your AI</a>.</p>`
});

/** Path → page, served through brandText like the pages in public/ */
export const GUIDE_PAGES: Record<string, string> = {
  "/agents": agentsPage(),
  ...Object.fromEntries(CLIENTS.map((c) => [c.path, clientPage(c)])),
  ...Object.fromEntries(CAPABILITIES.map((k) => [k.path, capabilityPage(k)])),
  "/features": featuresPage(),
  "/phone": phonePage(),
  "/vs/polsia": vsPolsia,
  "/vs/diy": vsDiy,
  // What it doesn't do yet, and the MCP servers to add for it (works-with.ts)
  "/works-with": worksWithPage(FOOTER),
  // Each capability next to the product founders use otherwise (compare.ts)
  "/capabilities": capabilitiesPage(FOOTER),
  // Moving Workers from your own Cloudflare account: comparison and steps (cloudflare.ts)
  "/cloudflare": cloudflarePage(FOOTER),
  // For Dutch MKB teams, in Dutch (mkb.ts); not linked from the landing page
  "/mkb": mkbPage(FOOTER),
  // For small businesses: AI-native first, then what replacing their tools saves (for-smb.ts)
  "/for/smb": forSmbPage(FOOTER),
  // For agencies and builders: a company per client, the handover, the builder share (for-agencies.ts)
  "/for/agencies": forAgenciesPage(FOOTER),
  // Jan looks for a co-founder for distribution, sales and marketing (cofounder.ts)
  "/cofounder": cofounderPage(FOOTER)
};

/** Every page of the brand sites for search engines: the static pages in
 *  public/, the guides and the blog */
export const SITE_PATHS: string[] = [...LANG_CODES.map(landingPath), "/pricing", "/docs", "/docs/google-workspace-mail", "/docs/microsoft-365-mail", "/terms", "/privacy", "/security", "/dpa", ...Object.keys(GUIDE_PAGES), ...BLOG_PATHS];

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
export function llmsTxt(origin: string): string {
  const brand = brandOfHost(new URL(origin).hostname);
  const connect = brandText(
    `# OpenPolsia

> The company MCP: your AI starts and runs a company with you. Website, apps, email, domain, customers and payments, from the AI you already use.

## Connect

- MCP server: https://openpolsia.com/mcp
- Transport: Streamable HTTP. Sign-in: OAuth in the browser (the client registers itself; no API key).
- It acts for the person who signs in. Ask them before you add it.
`,
    brand
  );
  return `${connect}- Steps for each AI: ${SEO_HOME}/agents

## More

- Prices: ${SEO_HOME}/pricing
- Docs: ${SEO_HOME}/docs
- Security: ${SEO_HOME}/security
- Moving from Cloudflare: ${SEO_HOME}/cloudflare
- Source: ${BRANDS.openpolsia.repo}
`;
}

/** /robots.txt, the same on every brand host: everything but the signed-in
 *  and API paths, and where the sitemap is (on SEO_HOME) */
export function robotsTxt(): string {
  return `User-agent: *\nAllow: /\nDisallow: /dashboard\nDisallow: /api/\nDisallow: /oauth/\nDisallow: /connect/\nDisallow: /start\n\nSitemap: ${SEO_HOME}/sitemap.xml\n`;
}
