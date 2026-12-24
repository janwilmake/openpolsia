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
import { FACES } from "./teams-faces";
import { MARK, appLd, faqBlock, faqLd, hero, icon, page, section, type FooterLinks } from "./site-kit";

const GET: [ic: string, title: string, text: string][] = [
  ["bolt", "Skills your whole team shares", "Write down once how your team works. Every colleague's AI follows it, whichever AI they use."],
  ["site", "Apps, not throwaway artifacts", "A dashboard or tool your AI builds gets its own address on your domain, a sign-in for your team and its own database."],
  ["plug", "Any AI, any subscription", "Each colleague uses the AI they already pay for. Switch AI and keep everything."],
  ["user", "Everyone their own account", "Colleagues sign in with Google, Microsoft or a link by email. People outside your organisation too."],
  ["shield", "Or only the AI you approve", "Hold customer data? Allow only your organisation's AI, with everyone signed in already. From January, starting with Claude."],
  ["lock", "Stored in the EU", "A new company of a founder in Europe keeps its files and its apps' data in the EU."]
];

// An example of what a team builds (a made-up company, made-up numbers):
// the apps panel of one company, each app on its own address
const APPS: { name: string; title: [string, string]; host: string; by: string; tags: string[]; stats: [string, string][] }[] = [
  { name: "clienthealth", title: ["Client", "Health"], host: "clienthealth.tidewater.team", by: "Sara", tags: ["CRM", "Meetings", "Support inbox"], stats: [["Clients", "48"], ["Average health", "71"]] },
  { name: "pipeline", title: ["Sales", "Pipeline"], host: "pipeline.tidewater.team", by: "Tom", tags: ["Deals", "Email"], stats: [["Open deals", "23"], ["This month", "9 won"]] },
  { name: "onboarding", title: ["New hire", "Onboarding"], host: "onboarding.tidewater.team", by: "Lina", tags: ["Checklist", "Docs"], stats: [["Starting", "3"], ["Steps done", "82%"]] }
];

// Tidewater's made-up logo: two waves on a teal tile
const TIDE = `<span class="tm-logo"><svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M3 10c2-2.5 4-2.5 6 0s4 2.5 6 0 4-2.5 6 0"/><path d="M3 15.5c2-2.5 4-2.5 6 0s4 2.5 6 0 4-2.5 6 0" opacity=".65"/></svg></span>`;

// A browser window with the company's own apps page, as a screenshot:
// light whatever the visitor's theme, each app's preview cut off
const appsPanel = () => `<figure class="tm-shotwin" role="img" aria-label="Example: the apps page of a made-up company, Tidewater, each app on its own address">
  <div class="tm-bar"><i></i><i></i><i></i><span>apps.tidewater.team</span></div>
  <div class="tm-page">
    <div class="tm-top"><span class="tm-brand">${TIDE}Tidewater</span><span class="tm-me">sara@tidewater.team<img class="tm-me-av" src="${FACES.Sara}" alt=""><span class="tm-btn">Sign out</span></span></div>
    <div class="tm-head"><div><small>Admin · ${APPS.length} live</small><h3>Apps of Tidewater.</h3></div><div class="tm-who"><span class="on">Everyone</span>${[...new Set(APPS.map((a) => a.by))].map((n) => `<span><img src="${FACES[n]}" alt="">${n}</span>`).join("")}</div></div>
    <div class="tm-apps">${APPS.map(
      (a) => `<div class="tm-app"><div class="tm-prev"><div class="tm-t">${TIDE}<b><span>${a.title[0]}</span> ${a.title[1]}</b></div><div class="tm-upd">Updated · 18 Dec 2026</div><div class="tm-tags">${a.tags.map((t) => `<span>${t}</span>`).join("")}</div><div class="tm-stats">${a.stats.map(([k, v]) => `<div><small>${k}</small><b>${v}</b></div>`).join("")}</div></div><div class="tm-foot"><div class="tm-name"><b>📌 ${a.name}</b><span class="tm-live">Live</span></div><div class="tm-host">${a.host}</div><div class="tm-by"><img class="tm-av" src="${FACES[a.by]}" alt="">${a.by}<span class="tm-files">Files</span></div></div></div>`
    ).join("")}</div>
  </div>
</figure>`;

const FAQ: [string, string][] = [
  ["Which AIs?", 'Claude, Grok Bot, ChatGPT, Gemini and any other AI that adds an MCP server. <a href="/agents">All AIs</a>'],
  ["What if we switch AI?", "Connect the new one. It reads the same skills, files and apps, so nothing is lost."],
  ["Who owns it?", "Your company: the skills, the files, the apps and their data. Not us, and not your AI vendor."],
  ["Where is our data?", 'In your company\'s own database, not shared with other companies. For a new company of a founder in Europe, that database and its files are in the EU. Where everything runs: <a href="/security#data">Security</a>'],
  ["Do we replace our tools?", 'No. Your AI uses your other tools through their own connectors, next to ours. <a href="/works-with">Works with</a>'],
  ["What happens after I sign up?", "You're on the waiting list. We take on teams one by one and email you when it's your turn."]
];

export function forTeamsPage(footer: FooterLinks): string {
  const lead = "Each colleague uses the AI they already pay for: Claude, Grok Bot, ChatGPT, Gemini or any AI with MCP. They all share the same skills, files and apps. Switch AI and keep everything.";
  const body = `
${hero({
  colors: ["#f6d58e", "#9a6512", "#2a1a04"],
  chip: `<span class="tile">${icon("files")}</span><span>For teams</span><span class="plus">·</span><span class="us">${MARK}OpenPolsia</span>`,
  h1: "Your team's skills and apps. In every AI.",
  lead,
  bullets: ["No lock-in to one AI or one subscription", "Everyone signs in with their own account", "New companies' data in the EU, for founders in Europe"],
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
.tm-shotwin{margin:8px 0 0;max-width:1040px;border-radius:14px;overflow:hidden;border:1px solid rgba(20,19,15,.18);box-shadow:0 2px 6px rgba(0,0,0,.08),0 24px 60px rgba(0,0,0,.18);color:#14130f;font-family:var(--sans)}
.tm-bar{display:flex;align-items:center;gap:7px;background:#e9e6df;padding:10px 14px;border-bottom:1px solid rgba(20,19,15,.1)}
.tm-bar i{width:11px;height:11px;border-radius:50%;background:#d6d2c9}
.tm-bar i:first-child{background:#ec6a5e}.tm-bar i:nth-child(2){background:#f4bf4f}.tm-bar i:nth-child(3){background:#61c554}
.tm-bar span{margin:0 auto;background:#fff;border-radius:7px;padding:4px 16px;font-size:12.5px;color:#6b6a62;min-width:40%;text-align:center}
.tm-page{position:relative;background:#f3f0eb;padding:22px 30px 0;max-height:470px;overflow:hidden}
.tm-page:before,.tm-page:after{content:"";position:absolute;border-radius:50%;filter:blur(60px);pointer-events:none}
.tm-page:before{width:420px;height:420px;right:-120px;top:-140px;background:rgba(40,175,170,.35)}
.tm-page:after{width:360px;height:360px;left:-140px;bottom:-160px;background:rgba(70,150,200,.3)}
.tm-page>*{position:relative;z-index:1}
.tm-top{display:flex;justify-content:space-between;align-items:center;margin-bottom:26px}
.tm-brand{display:flex;align-items:center;gap:9px;font-weight:800;font-size:19px}
.tm-me{display:flex;align-items:center;gap:12px;font-size:13px;color:#8a8880}
.tm-btn{background:#fff;color:#14130f;border:1px solid rgba(20,19,15,.12);border-radius:99px;padding:6px 14px;font-weight:700}
.tm-head{display:flex;justify-content:space-between;align-items:flex-end;gap:12px;flex-wrap:wrap;margin-bottom:18px}
.tm-head small{display:block;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#8a8880}
.tm-head h3{font-family:var(--sans);font-size:34px;font-weight:800;margin:4px 0 0;letter-spacing:-.03em;color:#14130f}
.tm-who{display:flex;gap:6px}
.tm-who span{display:flex;align-items:center;gap:6px;border:1px solid rgba(20,19,15,.12);border-radius:99px;padding:6px 14px;font-size:13px;font-weight:700;background:#fff}
.tm-who img{width:20px;height:20px;border-radius:50%;margin-left:-6px}
.tm-me-av{width:28px;height:28px;border-radius:50%}
.tm-who .on{background:#14130f;color:#fff;border-color:#14130f}
.tm-apps{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:18px;padding-bottom:26px}
.tm-app{background:#fff;border:1px solid rgba(11,100,112,.22);border-radius:18px;overflow:hidden;box-shadow:0 4px 14px rgba(20,19,15,.06)}
.tm-prev{padding:16px 16px 0;height:172px;overflow:hidden;border-bottom:1px solid rgba(20,19,15,.08);background:#fbfaf8}
.tm-t{display:flex;align-items:center;gap:10px;font-size:18px}
.tm-t span{color:#9a9890;font-weight:700}
.tm-logo{width:30px;height:30px;border-radius:8px;background:linear-gradient(160deg,#16a3a8,#0b6470);display:grid;place-items:center;flex:none}
.tm-logo svg{width:20px;height:20px}
.tm-upd{display:inline-block;margin-top:10px;background:#e2f3f1;color:#0b6470;border-radius:99px;padding:3px 10px;font-size:11px;font-weight:700}
.tm-tags{display:flex;flex-wrap:wrap;gap:5px;margin:8px 0 10px}
.tm-tags span{border:1px solid rgba(20,19,15,.12);border-radius:99px;padding:2px 9px;font-size:11px;font-weight:600;color:#55544d;background:#fff}
.tm-stats{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.tm-stats div{border:1px solid rgba(20,19,15,.1);border-radius:12px;padding:9px 11px 30px;background:#fff}
.tm-stats small{display:block;font-size:10.5px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#8a8880}
.tm-stats b{font-size:24px}
.tm-foot{padding:14px 16px 16px}
.tm-name{display:flex;justify-content:space-between;align-items:center}
.tm-name b{font-size:17px}
.tm-live{border:1px solid rgba(20,19,15,.14);border-radius:99px;padding:2px 10px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase}
.tm-live:before{content:"";display:inline-block;width:6px;height:6px;border-radius:50%;background:#16a3a8;margin-right:6px;vertical-align:1px}
.tm-host{color:#55544d;font-size:14px;margin:4px 0 10px}
.tm-by{display:flex;align-items:center;gap:8px;font-size:13.5px;color:#55544d}
.tm-av{width:24px;height:24px;border-radius:50%;object-fit:cover}
.tm-files{margin-left:auto;color:#0b6470;font-weight:700}
`;
