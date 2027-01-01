// /for/teams: for organisations of 50 to 200 people. The page starts with
// their pain (every team doing AI its own way, knowledge in personal
// accounts, no view of which AI touches which data, compliance pressure),
// then the answer: one company brain. The one CTA is a call with Jan (/call,
// the booking app: wrangler.json CALL_URL), at the top and the bottom.
//
// Every product claim is something it does today:
// - skills: skills/<name>/SKILL.md reach every connected AI (company-skills.ts)
// - one memory: the company's files, read by every connected AI (clients.ts)
// - internal apps: a real address, sign-in and a database (hosting/, app-auth.ts)
// - installed once: Claude auto-connect (mcp/auto-connect.ts, claude-org.ts),
//   which the owner turns on; for every company (EMA_COMPANIES "*")
// - only the AI you approve: the switch "Only our organisation's AI" (ai-access.ts)
// - leaving: removing someone ends their access (members.ts, team_block)
// - EU storage for new companies of founders in Europe (security.html#eu)
// - the standard DPA, accepted on the dashboard (dpa.html)
// - an activity log per company: who did what, from which app, how it signed in, kept a year
//   (security.html "Audit trail"); not a per-person audit log
// - the paperwork: the compliance-pack skill (not legal advice)
//
// GDPR, ISO 27001 and the EU AI Act are what we set up with an organisation
// we onboard (Jan, 24 Dec 2026), not a claim about the product: never
// "certified" or "compliant". The badges are our own marks, never the
// official logos (ISO's and certification bodies' marks are for certified
// organisations; GDPR and the AI Act have none). No prices, no invented
// numbers, logos or people. Single sign-on and rights per person or folder
// don't exist: the FAQ says "not yet".
import { MARK, appLd, faqBlock, faqLd, hero, icon, page, section } from "./site-kit";

type Card = [ic: string, title: string, text: string];

const CALL = (cls: string) => `<a class="btn ${cls}" href="/call">${icon("calendar")}Book a call with Jan</a>`;

const PAIN: Card[] = [
  ["user", "Every team on its own", "Each colleague prompts and builds in their own AI. What works for one never reaches the next."],
  ["files", "Knowledge in personal accounts", "Prompts, files and small tools live with the person. When they leave, so does what they built."],
  ["shield", "No view of AI use", "Which AI handles which data? GDPR, ISO 27001 and the EU AI Act all expect you to know."]
];

const BRAIN: Card[] = [
  ["bolt", "Work the same way", "Write down once how your team does a task. Every colleague's AI follows it."],
  ["chat", "One memory", "The company's files and decisions, read by every connected AI. New colleagues start where the others are."],
  ["site", "Internal apps, built in chat", "A tool one colleague's AI builds gets its own address, your team's sign-in and its own database."],
  ["plug", "Installed once", "Your Claude admin adds it for the organisation, and you turn it on. Colleagues are in, without signing up."],
  ["key", "Only the AI you approve", "One switch, and only your organisation's Claude reaches the company. Personal AI accounts get nothing."],
  ["lock", "It stays when people leave", "The skills, files and apps belong to the company. Remove someone and they're out."]
];

/** Our own marks: a glyph and the name. Not the official logos */
const BADGES: [glyph: string, name: string][] = [
  ['<path d="M12 3 5 6v5c0 4.5 3 8.4 7 10 4-1.6 7-5.5 7-10V6z"/><path d="m9 12 2 2 4-4"/>', "GDPR"],
  ['<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M10 12h5M10 16h5"/>', "ISO 27001"],
  ['<path d="M12 3 5 6v5c0 4.5 3 8.4 7 10 4-1.6 7-5.5 7-10V6z"/><path d="M9 11h6M9 14.5h6"/>', "EU AI Act"]
];
const badges = `<div class="tm-badges">${BADGES.map(([g, n]) => `<span class="tm-badge"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${g}</svg>${n}</span>`).join("")}</div>`;

const COMPLY: Card[] = [
  ["shield", "Stored in the EU", 'A new company of a team in Europe keeps its database, app data and files in the EU. <a href="/security#eu">Where data lives</a>'],
  ["files", "A standard DPA", 'Accept it for the company on the dashboard. The measures and sub-processors are in it. <a href="/dpa">DPA</a>'],
  ["grid", "An activity log per company", "Who did what, from which app, and how that session signed in, kept a year. Owner and admins see all of it."],
  ["check", "The paperwork, drafted", "Your AI drafts a list of where your apps use AI, a privacy statement and a breach log, from what they really do. A start for your own review."]
];

const FAQ: [string, string][] = [
  ["Is OpenPolsia ISO 27001 certified today?", "Not yet. For organisations we onboard, we set it up with you; ask on the call."],
  ["Which AIs?", 'Claude first: installing once and the approved-AI switch work with Claude Team and Enterprise. You turn them on yourself: <a href="/docs#claude-team">how</a>. Other AIs with MCP, such as ChatGPT, Gemini and Grok Bot, connect by each person\'s own sign-in. <a href="/agents">All AIs</a>'],
  ["Single sign-on or rights per person?", "Not yet. Colleagues come in through Claude, or sign in with Google, Microsoft or a link by email. Roles are per company: owner, admins and members."],
  ["Where is our data?", 'For a new company of a team in Europe: its database, its apps\' data and its files only in the EU. AI models and phone may process or keep data outside the EU; the owner can block them, except what apps use through your own keys. Where everything runs: <a href="/security">Security</a>'],
  ["Do we replace our tools?", 'No. Your AI uses your other tools through their own connectors, next to ours. <a href="/works-with">Works with</a>']
];

const cards = (list: Card[]) => `<div class="grid g2 tm-get">${list.map(([ic, t, p]) => `<div class="card"><span class="cap-ic">${icon(ic)}</span><h3>${t}</h3><p>${p}</p></div>`).join("")}</div>`;

export function forTeamsPage(): string {
  const lead = "In an organisation of 50 to 200 people, AI lands in personal accounts: prompts, files, small tools. Nobody sees which AI touches which data. OpenPolsia makes it one company brain.";
  const body = `
${hero({
  colors: ["#f6d58e", "#9a6512", "#2a1a04"],
  chip: `<span class="tile">${icon("files")}</span><span>For teams</span><span class="plus">·</span><span class="us">${MARK}OpenPolsia</span>`,
  h1: "Every team uses AI its own way. Who keeps control?",
  lead,
  bullets: [],
  ctas: CALL("btn-w"),
  hint: "With Jan, who makes OpenPolsia.",
  visual: ""
})}
${section({ h2: "What gets in the way", body: cards(PAIN) })}
${section({ h2: "One company brain", sub: "Shared skills, files, memory and internal apps, in every colleague's AI. Kept by the company.", body: cards(BRAIN) })}
${section({
  h2: "GDPR, ISO 27001 and the EU AI Act",
  body: `${badges}<p class="tm-big">For organisations we onboard: GDPR, ISO 27001 and EU AI Act, set up with you. When you get in touch, we take you through it: EU data, a DPA, a record of AI use and the evidence your auditor asks for.</p>${cards(COMPLY)}`
})}
${section({ h2: "Questions", body: faqBlock(FAQ) })}
  <div class="band"><div class="wrap">
    <div><h2>Talk to Jan about your organisation</h2><p>How your teams use AI today, and what one company brain changes.</p></div>
    ${CALL("btn-ink")}
  </div></div>`;
  return page({
    path: "/for/teams",
    title: "The company brain for organisations of 50 to 200 people: OpenPolsia for teams",
    description: lead,
    body,
    css: CSS,
    ld: [appLd("/for/teams", lead), faqLd(FAQ)]
  });
}

const CSS = `
.hero .ticks:empty{display:none}
.tm-get{margin-top:20px;max-width:900px}
.tm-get .cap-ic{margin-bottom:12px}
.tm-get a{color:var(--forest)}
.tm-big{font-size:18px;line-height:1.5;max-width:36em;margin:16px 0 4px}
.tm-badges{display:flex;flex-wrap:wrap;gap:10px;margin-top:18px}
.tm-badge{display:inline-flex;align-items:center;gap:8px;padding:9px 16px 9px 12px;border:1px solid var(--rule);border-radius:999px;background:var(--card);font:700 15px var(--sans);letter-spacing:.2px;color:var(--ink)}
.tm-badge svg{width:22px;height:22px;color:var(--forest)}
.band .btn{flex:none}
`;
