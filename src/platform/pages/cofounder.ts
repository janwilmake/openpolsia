// /cofounder: Jan looks for a co-founder who loves distribution, sales and
// marketing. Few words; the lists carry it. Contact is a call (/call, the
// booking app, worker.ts) or a DM on X; no email address on the page.
import { MARK, appLd, hero, icon, page, section, type FooterLinks } from "./site-kit";

const X_URL = "https://x.com/janwilmake";
const REPO_URL = "https://github.com/janwilmake/openpolsia";
const POST_PATH = "/blog/we-built-cloudflare-on-top-of-cloudflare";

const THERE: string[] = [
  "The product and the platform: live, and founders use it.",
  `Open source, <a href="${REPO_URL}">on GitHub</a>.`,
  `My twenty years of building. <a href="${POST_PATH}">How it's built</a>.`
];

const CTAS = `<a class="btn btn-w" href="/call">${icon("calendar")}Book a call</a><a class="btn btn-o" href="${X_URL}" target="_blank" rel="noopener">DM on X${icon("arrow")}</a>`;

export function cofounderPage(footer: FooterLinks): string {
  const body = `
${hero({
  colors: ["#f2d6a2", "#8c5a1e", "#1f1207"],
  chip: `<span class="tile">${icon("user")}</span><span>Co-founder</span><span class="plus">·</span><span class="us">${MARK}OpenPolsia</span>`,
  h1: "Looking for a co-founder who loves distribution",
  bullets: ["Distribution, sales and marketing are yours", "The first 100 paying customers", "Then growth, over the years"],
  ctas: CTAS,
  hint: "From Jan, who makes OpenPolsia.",
  visual: ""
})}
${section({
  h2: "What's there",
  body: `<div class="prose"><ul>${THERE.map((t) => `<li>${t}</li>`).join("")}</ul></div>`
})}
${section({
  h2: "Why",
  body: `<div class="prose"><p>I'm good at building and bad at getting it to people. Good ideas should thrive.</p></div>`
})}
${section({
  h2: "Terms",
  body: `<div class="prose"><ul><li>Shares, by agreement.</li><li>Hyre is my day job. I build OpenPolsia in the evenings and weekends, so you'd lead the growth side.</li></ul></div>`
})}
  <div class="band"><div class="wrap">
    <div><h2>Is that you?</h2><p>Book a call with Jan, or <a href="${X_URL}" target="_blank" rel="noopener">DM me on X</a>.</p></div>
    <a class="btn btn-ink" href="/call">${icon("calendar")}Book a call</a>
  </div></div>`;
  const description = "OpenPolsia is looking for a co-founder who loves distribution, sales and marketing: the first 100 paying customers, then growth over the years.";
  return page({
    path: "/cofounder",
    title: "Co-founder wanted at OpenPolsia: distribution, sales and marketing",
    description,
    body,
    footer,
    ld: [appLd("/cofounder", description)]
  });
}
