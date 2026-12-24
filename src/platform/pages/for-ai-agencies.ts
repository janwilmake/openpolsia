// /for/ai-agencies (was /for/agencies: a 301, guides.ts GUIDE_REDIRECTS):
// for AI agencies, our partners: they roll out the company brain (/for/teams)
// at organisations of 50 to 200 people, host what they build for them, hand
// it over and earn from it. The closest partner: /cofounder.
//
// Every fact is the product's own: createCompany with parent (the agency's
// company) shows the client's under it; manageTeam invite with role owner
// hands it over in one step and makes the builder an admin (members.ts);
// setupPayments for the client's email and bought domains in the client's
// name move with the handover (handover.ts transferBlockers); the builder
// share, worded as on /pricing (pricing.ts BUILDER_SHARE_BPS and
// BUILDER_SHARE_MONTHS); apps with AI and scheduled jobs (hosting/); the
// client-work skill's recipes; moving Workers in (/cloudflare).
import { BUILDER_SHARE_BPS, BUILDER_SHARE_MONTHS } from "../pricing";
import { MARK, appLd, claudeAddUrl, esc, faqBlock, faqLd, hero, icon, page, section, type FooterLinks } from "./site-kit";

/** Add to Claude, counted as this page's (?ref=ai-agencies) */
const AGENCIES_ADD = esc(claudeAddUrl("ai-agencies"));

/** The builder share, worded as on /pricing */
const SHARE = `You get ${BUILDER_SHARE_BPS / 100}% of what we earn from it for ${BUILDER_SHARE_MONTHS} months after the handover.`;

const STEPS: [title: string, text: string][] = [
  ["Build it under your agency", "A company per client, made with your agency as its parent. It shows under yours."],
  ["Hand it over", "Invite the client as owner. They choose whether you stay on as admin. Live payments and bought domains are in the client's name from day 1, so they move along."],
  ["Earn from it", SHARE]
];

const GET: string[] = [
  'One company brain per client: their skills, files and apps, in every colleague\'s AI. <a href="/for/teams">What it gives them</a>',
  "A place to run what you build: sites, apps with AI in them and jobs on a schedule, on the client's own domain.",
  "The client owns it: their domain, their payments, their data. No servers of yours to keep running.",
  "After the handover the client runs it from their own AI, and you can stay on to help."
];

const BUILD: [ic: string, name: string, what: string][] = [
  ["site", "Websites and apps", "On the client's own domain."],
  ["bolt", "AI in their apps", "Assistants and jobs that run on their own."],
  ["user", "Customer portal", "Customers sign in to see orders and bookings."],
  ["files", "Client CMS", "The client edits text and photos without AI."],
  ["check", "Review box", "The client comments on a preview and approves."],
  ["pay", "Proposals", "Signed online, with a deposit link."]
];

const FAQ: [string, string][] = [
  ["Who pays for the client's usage?", "The company's owner: you while you build, the client after the handover. Companies are free; usage is at cost + 10% above {{FREE_ALLOWANCE_USD}} a month. See <a href=\"/pricing\">pricing</a>."],
  ["What is the builder share?", `Built a company for someone? ${SHARE}`],
  ["Can I keep helping after the handover?", "Yes, when the client ticks it as they take over. You stay on as admin, until they remove you. Every change is recorded, with who made it."],
  ["I already host clients' work on Cloudflare. Can I bring it?", 'Yes. Workers move over from your own Cloudflare account: <a href="/cloudflare">how it works</a>.'],
  ["Can we partner more closely?", 'Yes. We\'re looking for an AI agency as co-founder: you bring the customers, we bring the platform. <a href="/cofounder">Co-founder</a>'],
  ["Does the client need Claude?", "To run it themselves, yes: their own Claude (a plan from Anthropic) with OpenPolsia added. The site and apps run either way."]
];

export function forAiAgenciesPage(footer: FooterLinks): string {
  const body = `
${hero({
  colors: ["#c9bdf2", "#4b3a8c", "#120d24"],
  chip: `<span class="tile">${icon("grid")}</span><span>For AI agencies</span><span class="plus">·</span><span class="us">${MARK}OpenPolsia</span>`,
  h1: "A home for the AI you build for clients.",
  lead: "Roll out one company brain at organisations of 50 to 200 people. Host what you build, hand it over, and keep earning from it.",
  bullets: ["A company per client, under your agency", "Hand it over in one step", `${BUILDER_SHARE_BPS / 100}% of what we earn from it for ${BUILDER_SHARE_MONTHS} months`],
  ctas: `<a class="btn btn-w" href="${AGENCIES_ADD}" target="_blank" rel="noopener">${icon("plug")}Add to Claude</a><a class="btn btn-o" href="#how">How it works${icon("arrow")}</a>`,
  hint: "Free to start. Companies are free.",
  visual: ""
})}
${section({
  id: "how",
  h2: "How it works",
  body: `<div class="grid g3">${STEPS.map(([t, p], i) => `<div class="card"><span class="num">${i + 1}</span><h3>${t}</h3><p>${p}</p></div>`).join("")}</div>`,
  cls: "ag-steps"
})}
${section({
  h2: "What you get",
  body: `<ul class="ag-list">${GET.map((c) => `<li>${icon("check")}<span>${c}</span></li>`).join("")}</ul>`
})}
${section({
  h2: "What you can build",
  body: `<div class="caps ag-build">${BUILD.map(([ic, name, what]) => `<div class="cap"><span class="cap-ic">${icon(ic)}</span><span><b>${name}</b><small>${what}</small></span></div>`).join("")}</div>`
})}
${section({ h2: "Questions", body: faqBlock(FAQ) })}
  <div class="band"><div class="wrap">
    <div><h2>Bring your first client</h2><p>Free to start.</p></div>
    <a class="btn btn-ink" href="${AGENCIES_ADD}" target="_blank" rel="noopener">${icon("plug")}Add to Claude</a>
  </div></div>`;
  const description = `For AI agencies: host what you build for clients, a company per client, hand it over in one step, and earn ${BUILDER_SHARE_BPS / 100}% of what we earn from it for ${BUILDER_SHARE_MONTHS} months.`;
  return page({
    path: "/for/ai-agencies",
    title: "OpenPolsia for AI agencies: host what you build for clients, hand it over, earn from it",
    description,
    body,
    footer,
    css: CSS,
    ld: [appLd("/for/ai-agencies", description), faqLd(FAQ)]
  });
}

const CSS = `
.ag-steps .card .num{margin-bottom:14px}
.ag-list{list-style:none;margin-top:20px;display:grid;gap:12px;max-width:40em}
.ag-list li{display:flex;gap:12px;align-items:flex-start;font-size:17px;line-height:1.45}
.ag-list a{color:var(--forest)}
.ag-list .ico{width:22px;height:22px;padding:3px;border-radius:50%;background:var(--leaf);color:var(--forest);stroke-width:3;margin-top:1px}
.ag-build{grid-template-columns:repeat(3,minmax(0,1fr))}
@media (max-width:1020px){.ag-build{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:680px){.ag-build{grid-template-columns:1fr}}
`;
