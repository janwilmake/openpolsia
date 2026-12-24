// /cofounder: we look for an AI agency as co-founder (Jan, 24 Dec 2026): an
// agency that helps organisations of 50 to 200 people adopt AI. They bring
// the customers and the adoption work; OpenPolsia is the platform they roll
// out, the company brain (/for/teams). How partners work today:
// /for/ai-agencies. Few words; the lists carry it. Contact is a call (/call,
// the booking app, worker.ts) or a DM on X; no email address on the page.
import { MARK, appLd, hero, icon, page, section, type FooterLinks } from "./site-kit";

const X_URL = "https://x.com/janwilmake";
const REPO_URL = "https://github.com/janwilmake/openpolsia";
const POST_PATH = "/blog/we-built-cloudflare-on-top-of-cloudflare";

const SPLIT: string[] = [
  "<b>You:</b> organisations of 50 to 200 people that want to adopt AI, and the work to get them there.",
  '<b>Us:</b> the platform you roll out, one company brain in every colleague\'s AI. <a href="/for/teams">What it gives them</a>',
  '<b>Together:</b> how partners work today. <a href="/for/ai-agencies">For AI agencies</a>'
];

const THERE: string[] = [
  "The product and the platform: live, and in use.",
  `Open source, <a href="${REPO_URL}">on GitHub</a>.`,
  `My twenty years of building. <a href="${POST_PATH}">How it's built</a>.`
];

const CTAS = `<a class="btn btn-w" href="/call">${icon("calendar")}Book a call</a><a class="btn btn-o" href="${X_URL}" target="_blank" rel="noopener">DM on X${icon("arrow")}</a>`;

export function cofounderPage(footer: FooterLinks): string {
  const body = `
${hero({
  colors: ["#f2d6a2", "#8c5a1e", "#1f1207"],
  chip: `<span class="tile">${icon("user")}</span><span>Co-founder</span><span class="plus">·</span><span class="us">${MARK}OpenPolsia</span>`,
  h1: "Looking for an AI agency as co-founder",
  bullets: ["You bring the customers and the adoption work", "We bring the platform: the company brain", "For organisations of 50 to 200 people"],
  ctas: CTAS,
  hint: "From Jan, who makes OpenPolsia.",
  visual: ""
})}
${section({
  h2: "Who does what",
  body: `<div class="prose"><ul>${SPLIT.map((t) => `<li>${t}</li>`).join("")}</ul></div>`
})}
${section({
  h2: "What's there",
  body: `<div class="prose"><ul>${THERE.map((t) => `<li>${t}</li>`).join("")}</ul></div>`
})}
${section({
  h2: "Terms",
  body: `<div class="prose"><ul><li>Shares, by agreement.</li><li>Hyre is my day job, so you'd lead the customer side.</li></ul></div>`
})}
  <div class="band"><div class="wrap">
    <div><h2>Is that your agency?</h2><p>Book a call with Jan, or <a href="${X_URL}" target="_blank" rel="noopener">DM me on X</a>.</p></div>
    <a class="btn btn-ink" href="/call">${icon("calendar")}Book a call</a>
  </div></div>`;
  const description = "OpenPolsia is looking for an AI agency as co-founder: you help organisations of 50 to 200 people adopt AI, and roll out our company brain.";
  return page({
    path: "/cofounder",
    title: "Co-founder wanted at OpenPolsia: an AI agency that rolls out the company brain",
    description,
    body,
    footer,
    ld: [appLd("/cofounder", description)]
  });
}
