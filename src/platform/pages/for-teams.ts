// /for/teams: for teams and bigger organisations that use more than one AI.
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
  ["files", "One shared memory", "Your team's files and know-how, readable by every AI you connect. Owned by you, not by one AI vendor."],
  ["site", "Apps, not throwaway artifacts", "What your AI builds gets a real link, secure sign-in, a database and your own domain."],
  ["user", "Everyone their own account", "Colleagues sign in with Google, Microsoft or a link by email. People outside your organisation too."],
  ["plug", "Keep your tools", 'Your AI uses your other tools through their own connectors, next to ours. <a href="/works-with">Works with</a>']
];

const FAQ: [string, string][] = [
  ["Which AIs?", 'Claude, Grok Bot, Gemini, ChatGPT and any other AI that adds an MCP server. <a href="/agents">All AIs</a>'],
  ["What if we switch AI?", "Connect the new one. It reads the same files and apps, so nothing is lost."],
  ["Who owns it?", "Your company: the files, the apps and their data. Not us, and not your AI vendor."],
  ["What happens after I sign up?", "You're on the waiting list. We take on teams one by one and email you when it's your turn."]
];

export function forTeamsPage(footer: FooterLinks): string {
  const lead = "Your team's files, apps and know-how in one place that Claude, Grok Bot, Gemini, ChatGPT or any AI with MCP can use. Switch AI and keep everything.";
  const body = `
${hero({
  colors: ["#f6d58e", "#9a6512", "#2a1a04"],
  chip: `<span class="tile">${icon("files")}</span><span>For teams</span><span class="plus">·</span><span class="us">${MARK}OpenPolsia</span>`,
  h1: "One memory for every AI.",
  lead,
  bullets: ["Owned by you, not by one AI vendor", "Everyone signs in with their own account", "No need to replace your tools"],
  ctas: `${joinForm("yourcompany.com")}<a class="btn btn-o" href="/call">Talk to us${icon("arrow")}</a>`,
  hint: "Paste your company's website to join the waiting list.",
  visual: ""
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
    <div><h2>Give every AI the same memory</h2><p>Join the waiting list, or talk to us about your team.</p></div>
    <div class="ctas"><a class="btn btn-ink" href="#w-url">Join the waiting list</a><a class="btn btn-line" href="/call">Talk to us</a></div>
  </div></div>`;
  return page({
    path: "/for/teams",
    title: "One memory for every AI: OpenPolsia for teams",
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
`;
