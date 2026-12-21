// /for/teams: for teams and bigger organisations that use more than one AI:
// no lock-in to one AI vendor or subscription. The company's skills
// (skills/<name>/SKILL.md, company-skills.ts) reach every connected AI.
// The company's files are one memory every connected AI reads (any MCP
// client: clients.ts); what the AI builds is an app with a real link,
// sign-in, a database and the company's domain (hosting/); everyone signs
// in with their own account, Google, Microsoft or a link by email
// (members.ts, app-auth.ts); their other tools stay, through those tools'
// own MCP servers (/works-with).
//
// Only what the product does today. Single sign-on, audit logs and rights
// per folder don't exist: the page says "talk to us", never that we have
// them. No prices. The CTA is the waiting-list form (for-doors.ts joinForm)
// and /call.
import { JOIN_CSS, joinForm } from "./for-doors";
import { MARK, appLd, faqBlock, faqLd, hero, icon, page, section, type FooterLinks } from "./site-kit";

const GET: [ic: string, title: string, text: string][] = [
  ["bolt", "Skills your whole team shares", "Write down once how your team works. Every colleague's AI follows it, whichever AI they use."],
  ["site", "Apps, not throwaway artifacts", "A dashboard or tool your AI builds gets its own address on your domain, a sign-in for your team and its own database."],
  ["plug", "Any AI, any subscription", "Each colleague uses the AI they already pay for. Switch AI and keep everything."],
  ["user", "Everyone their own account", "Colleagues sign in with Google, Microsoft or a link by email. People outside your organisation too."]
];

// An example of what a team builds (a made-up company, made-up numbers):
// the apps panel of one company, each app on its own address
const APPS: { name: string; title: [string, string]; host: string; by: string; tags: string[]; stats: [string, string][] }[] = [
  { name: "clienthealth", title: ["Client", "Health"], host: "clienthealth.tidewater.team", by: "Sara", tags: ["CRM", "Meetings", "Support inbox"], stats: [["Clients", "48"], ["Average health", "71"]] },
  { name: "pipeline", title: ["Sales", "Pipeline"], host: "pipeline.tidewater.team", by: "Tom", tags: ["Deals", "Email"], stats: [["Open deals", "23"], ["This month", "9 won"]] },
  { name: "onboarding", title: ["New hire", "Onboarding"], host: "onboarding.tidewater.team", by: "Lina", tags: ["Checklist", "Docs"], stats: [["Starting", "3"], ["Steps done", "82%"]] }
];

const appsPanel = () => `<div class="tm-panel" role="img" aria-label="Example: the apps of a made-up company, Tidewater, each on its own address">
  <div class="tm-head"><div><small>Example · ${APPS.length} live</small><h3>Apps of Tidewater.</h3></div><div class="tm-who"><span class="on">Everyone</span><span>Sara</span></div></div>
  <div class="tm-apps">${APPS.map(
    (a) => `<div class="tm-app"><div class="tm-shot"><div class="tm-t"><span class="tm-logo">T</span><b><span>${a.title[0]}</span> ${a.title[1]}</b></div><div class="tm-tags">${a.tags.map((t) => `<span>${t}</span>`).join("")}</div><div class="tm-stats">${a.stats.map(([k, v]) => `<div><small>${k}</small><b>${v}</b></div>`).join("")}</div></div><div class="tm-foot"><div class="tm-name"><b>${a.name}</b><span class="tm-live">Live</span></div><div class="tm-host">${a.host}</div><div class="tm-by"><span class="tm-av">${a.by[0]}</span>${a.by}<span class="tm-files">Files</span></div></div></div>`
  ).join("")}</div>
</div>`;

const FAQ: [string, string][] = [
  ["Which AIs?", 'Claude, Grok Bot, Gemini, ChatGPT and any other AI that adds an MCP server. <a href="/agents">All AIs</a>'],
  ["What if we switch AI?", "Connect the new one. It reads the same skills, files and apps, so nothing is lost."],
  ["Who owns it?", "Your company: the skills, the files, the apps and their data. Not us, and not your AI vendor."],
  ["Do we replace our tools?", 'No. Your AI uses your other tools through their own connectors, next to ours. <a href="/works-with">Works with</a>'],
  ["What happens after I sign up?", "You're on the waiting list. We take on teams one by one and email you when it's your turn."]
];

export function forTeamsPage(footer: FooterLinks): string {
  const lead = "Each colleague uses the AI they already pay for: Claude, ChatGPT, Grok Bot, Gemini or any AI with MCP. They all share the same skills, files and apps. Switch AI and keep everything.";
  const body = `
${hero({
  colors: ["#f6d58e", "#9a6512", "#2a1a04"],
  chip: `<span class="tile">${icon("files")}</span><span>For teams</span><span class="plus">·</span><span class="us">${MARK}OpenPolsia</span>`,
  h1: "Your team's skills and apps. In every AI.",
  lead,
  bullets: ["No lock-in to one AI or one subscription", "Everyone signs in with their own account", "The data stays in your company's own database"],
  ctas: `${joinForm("yourcompany.com")}<a class="btn btn-o" href="/call">Talk to us${icon("arrow")}</a>`,
  hint: "Paste your company's website to join the waiting list.",
  visual: ""
})}
${section({
  h2: "What your team builds",
  body: `<p class="tm-big">Built by one colleague in their own AI. On your own address. The data stays in your company's database.</p>${appsPanel()}`
})}
${section({
  h2: "What you get",
  body: `<div class="grid g2 tm-get">${GET.map(([ic, t, p]) => `<div class="card"><span class="cap-ic">${icon(ic)}</span><h3>${t}</h3><p>${p}</p></div>`).join("")}</div>`
})}
${section({
  h2: "Rolling it out wider?",
  body: `<p class="tm-big">For larger rollouts, with single sign-on, audit logs or rights per folder: talk to us.</p><p><a class="btn btn-ink" href="/call">Talk to us${icon("arrow")}</a></p>`
})}
${section({ h2: "Questions", body: faqBlock(FAQ) })}
  <div class="band"><div class="wrap">
    <div><h2>Give every AI the same skills and apps</h2><p>Join the waiting list, or talk to us about your team.</p></div>
    <div class="ctas"><a class="btn btn-ink" href="#w-url">Join the waiting list</a><a class="btn btn-line" href="/call">Talk to us</a></div>
  </div></div>`;
  return page({
    path: "/for/teams",
    title: "Your team's skills and apps in every AI: OpenPolsia for teams",
    description: lead,
    body,
    footer,
    css: JOIN_CSS + CSS,
    ld: [appLd("/for/teams", lead), faqLd(FAQ)]
  });
}

const CSS = `
.tm-get{margin-top:20px;max-width:900px}
.tm-get .cap-ic{margin-bottom:12px}
.tm-get a{color:var(--forest)}
.tm-big{font-size:18px;line-height:1.5;max-width:36em;margin:16px 0 20px}
.band .ctas{margin-top:0}
.tm-panel{background:var(--card2);border:1px solid var(--rule);border-radius:22px;padding:24px;max-width:1000px;box-shadow:var(--shadow)}
.tm-head{display:flex;justify-content:space-between;align-items:flex-end;gap:12px;flex-wrap:wrap;margin-bottom:18px}
.tm-head small{display:block;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.tm-head h3{font-size:28px;margin:4px 0 0;letter-spacing:-.02em}
.tm-who{display:flex;gap:6px}
.tm-who span{border:1px solid var(--rule);border-radius:99px;padding:5px 12px;font-size:13px;font-weight:600;background:var(--card)}
.tm-who .on{background:var(--ink);color:var(--paper);border-color:var(--ink)}
.tm-apps{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:16px}
.tm-app{background:var(--card);border:1px solid var(--rule);border-radius:18px;overflow:hidden}
.tm-shot{padding:16px 16px 14px;border-bottom:1px solid var(--rule);height:168px;overflow:hidden}
.tm-t{display:flex;align-items:center;gap:10px;font-size:17px}
.tm-t span{color:var(--muted);font-weight:600}
.tm-logo{width:30px;height:30px;border-radius:8px;background:#1f5fd6;color:#fff !important;display:grid;place-items:center;font-size:14px;font-weight:800;flex:none}
.tm-tags{display:flex;flex-wrap:wrap;gap:5px;margin:12px 0}
.tm-tags span{border:1px solid var(--rule);border-radius:99px;padding:2px 9px;font-size:11.5px;color:var(--muted)}
.tm-stats{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.tm-stats div{border:1px solid var(--rule);border-radius:12px;padding:9px 11px}
.tm-stats small{display:block;font-size:10.5px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.tm-stats b{font-size:22px}
.tm-foot{padding:14px 16px 16px}
.tm-name{display:flex;justify-content:space-between;align-items:center}
.tm-name b{font-size:17px}
.tm-live{border:1px solid var(--rule);border-radius:99px;padding:2px 10px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase}
.tm-live:before{content:"";display:inline-block;width:6px;height:6px;border-radius:50%;background:#1f5fd6;margin-right:6px;vertical-align:1px}
.tm-host{color:var(--muted);font-size:14px;margin:4px 0 10px}
.tm-by{display:flex;align-items:center;gap:8px;font-size:13.5px;color:var(--muted)}
.tm-av{width:22px;height:22px;border-radius:50%;background:var(--leaf);color:var(--forest);display:grid;place-items:center;font-size:11px;font-weight:700}
.tm-files{margin-left:auto;color:#1f5fd6;font-weight:600}
`;
