// /for/agencies: for agencies, freelancers and builders who build a
// client's business or tools on OpenPolsia. The pitch to the client: an
// AI-native business, and cheaper than its SaaS tools (for-smb.ts).
//
// Every fact is the product's own: createCompany with parent (the agency's
// company) shows the client's under it; members invite with role owner
// hands it over in one step and makes the builder an admin (members.ts);
// setupPayments for the client's email and bought domains in the client's
// name move with the handover (members.ts transferBlockers); the builder
// share, worded as on /pricing (pricing.ts BUILDER_SHARE_BPS and
// BUILDER_SHARE_MONTHS); the client-work skill's recipes.
import { CLIENTS } from "./clients";
import { BUILDER_SHARE_BPS, BUILDER_SHARE_MONTHS } from "../pricing";
import { SAAS_TOTAL_USD } from "./for-smb";
import { MARK, appLd, faqBlock, faqLd, floatsOf, hero, heroMock, icon, page, section, urlFor, type FooterLinks } from "./site-kit";

/** Add to Claude, counted as this page's (?ref=agencies) */
const AGENCIES_ADD = `https://claude.ai/customize/connectors?modal=add-custom-connector&amp;connectorName=Open%20Polsia&amp;connectorUrl=${encodeURIComponent(urlFor("agencies"))}`;

/** The builder share, worded as on /pricing */
const SHARE = `You get ${BUILDER_SHARE_BPS / 100}% of what we earn from it for ${BUILDER_SHARE_MONTHS} months after the handover.`;

const STEPS: [title: string, text: string][] = [
  ["Build it under your agency", "A company per client, made with your agency as its parent. It shows under yours."],
  ["Hand it over", "Invite the client as owner. You stay on as admin. Live payments and bought domains are in the client's name from day 1, so they move along."],
  ["Earn from it", SHARE]
];

const SELL: string[] = [
  "An AI-native business: the client asks their own Claude, it does the work.",
  `It replaces about $${SAAS_TOTAL_USD} a month of tools, so the rebuild pays for itself.`,
  "Their own domain, payments and data; no platform of yours to keep running."
];

const BUILD: [ic: string, name: string, what: string][] = [
  ["site", "Website and apps", "On the client's own domain."],
  ["calendar", "Bookings", "Paid or free, with calendar invites."],
  ["user", "Customer portal", "Customers sign in to see orders and bookings."],
  ["files", "Client CMS", "The client edits text and photos without AI."],
  ["check", "Review box", "The client comments on a preview and approves."],
  ["pay", "Proposals", "Signed online, with a deposit link."]
];

const FAQ: [string, string][] = [
  ["Who pays for the client's usage?", "The company's owner: you while you build, the client after the handover. Companies are free; usage is at cost + 10% above {{FREE_ALLOWANCE_USD}} a month. See <a href=\"/pricing\">pricing</a>."],
  ["What is the builder share?", `Built a company for someone? ${SHARE}`],
  ["Can I keep helping after the handover?", "Yes. You stay on as admin, until the client removes you. Every change is recorded, with who made it."],
  ["Does the client need Claude?", "To run it themselves, yes: their own Claude (a plan from Anthropic) with OpenPolsia added. The site and apps run either way."]
];

export function forAgenciesPage(footer: FooterLinks): string {
  const claude = CLIENTS.find((c) => c.path === "/claude")!;
  const body = `
${hero({
  colors: ["#c9bdf2", "#4b3a8c", "#120d24"],
  chip: `<span class="tile">${icon("grid")}</span><span>For agencies</span><span class="plus">·</span><span class="us">${MARK}OpenPolsia</span>`,
  h1: "Make your clients' businesses AI-native.",
  lead: "And cheaper to run. You build it, they own it.",
  bullets: ["A company per client, under your agency", "Hand it over in one step", `${BUILDER_SHARE_BPS / 100}% of what we earn from it for ${BUILDER_SHARE_MONTHS} months`],
  ctas: `<a class="btn btn-w" href="${AGENCIES_ADD}" target="_blank" rel="noopener">${icon("plug")}Add to Claude</a><a class="btn btn-o" href="/for/smb#savings">What it saves your clients${icon("arrow")}</a>`,
  hint: "Free to start. Companies are free.",
  visual: heroMock({
    client: "Claude",
    logo: claude.logo,
    ui: claude.ui,
    ask: "Build the bakery's site and bookings under my agency, then hand it to the owner.",
    rows: [
      ["grid", "createCompany", "Company made", "Under your agency", "ok"],
      ["site", "deployApp", "Site and bookings", "Preview ready", "ok"],
      ["user", "members", "Owner invited", "Hands it over", "wait"]
    ],
    floats: floatsOf([
      ["site", "Website"],
      ["calendar", "Bookings"],
      ["pay", "Payments"],
      ["domain", "Their domain"],
      ["user", "Handover"],
      ["mail", "Email"]
    ])
  })
})}
${section({
  h2: "How it works",
  body: `<div class="grid g3">${STEPS.map(([t, p], i) => `<div class="card"><span class="num">${i + 1}</span><h3>${t}</h3><p>${p}</p></div>`).join("")}</div>`,
  cls: "ag-steps"
})}
${section({
  h2: "What you sell",
  body: `<ul class="ag-list">${SELL.map((c) => `<li>${icon("check")}<span>${c}</span></li>`).join("")}</ul>
    <p class="ag-more"><a href="/for/smb#savings">What it saves, tool by tool${icon("arrow")}</a></p>`
})}
${section({
  h2: "What you build",
  body: `<div class="caps ag-build">${BUILD.map(([ic, name, what]) => `<div class="cap"><span class="cap-ic">${icon(ic)}</span><span><b>${name}</b><small>${what}</small></span></div>`).join("")}</div>`
})}
${section({ h2: "Questions", body: faqBlock(FAQ) })}
  <div class="band"><div class="wrap">
    <div><h2>Build your first client company</h2><p>Free to start.</p></div>
    <a class="btn btn-ink" href="${AGENCIES_ADD}" target="_blank" rel="noopener">${icon("plug")}Add to Claude</a>
  </div></div>`;
  const description = `Build your clients' businesses on OpenPolsia: AI-native and cheaper than their SaaS tools. Hand each over in one step; earn ${BUILDER_SHARE_BPS / 100}% of what we earn for ${BUILDER_SHARE_MONTHS} months.`;
  return page({
    path: "/for/agencies",
    title: "OpenPolsia for agencies: build AI-native businesses for your clients",
    description,
    body,
    footer,
    css: CSS,
    ld: [appLd("/for/agencies", description), faqLd(FAQ)]
  });
}

const CSS = `
.ag-steps .card .num{margin-bottom:14px}
.ag-list{list-style:none;margin-top:20px;display:grid;gap:12px;max-width:40em}
.ag-list li{display:flex;gap:12px;align-items:flex-start;font-size:17px;line-height:1.45}
.ag-list .ico{width:22px;height:22px;padding:3px;border-radius:50%;background:var(--leaf);color:var(--forest);stroke-width:3;margin-top:1px}
.ag-more{margin-top:18px}
.ag-more a{display:inline-flex;align-items:center;gap:6px;color:var(--forest);font-weight:600}
.ag-more .ico{width:16px;height:16px}
.ag-build{grid-template-columns:repeat(3,minmax(0,1fr))}
@media (max-width:1020px){.ag-build{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:680px){.ag-build{grid-template-columns:1fr}}
`;
