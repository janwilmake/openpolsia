// The AI clients the guide pages cover (pages/guides.ts builds one page
// per client from these). Each client's steps were checked on that
// client's own docs: the first seven (Claude ... VS Code) on 6 Dec 2026
// (PR #157), the others on 6 Dec 2026 too (this file's PR; sources in the
// PR description); Gemini (the app), Grok Bot and Dots on 12 Dec 2026, on
// support.google.com, docs.grok.com and help.openai.com, not tried by us
// yet; all of them again on 13 Dec 2026, on paper only: which can be set up
// on a phone (phone), and the shortest way in. The order: the assistants most people know first. A client that can't sign in with OAuth to a remote
// server has no page here.
//
// Written naming OpenPolsia and openpolsia.com (brandText renames them on
// firmkit.ai). Every connector URL carries ?ref=<client> (mcp-oauth.ts
// cleanRef: [a-z0-9-], at most 32), so the funnel counts each page.

import type { ClientUi, LogoSpec } from "./site-kit";
import { CHATGPT_LISTING, claudeAddUrl, configFor, copyBox, esc, urlFor } from "./site-kit";

/** What a founder asks for, and what OpenPolsia does for it (shared by
 *  every client page; each client brings its own prompt) */
export const USES = {
  landing: { cap: "site", title: "Launch a landing page", does: "Writes the page, deploys a preview, tests it, and puts it live when you say yes.", tools: ["deployApp", "testApp", "promoteApp"] },
  signup: { cap: "site", title: "Collect sign-ups", does: "A form on your website that saves each sign-up, always free; an email to each sign-up needs a saved card with auto-recharge or a monthly top-up.", tools: ["deployApp", "testAppWrite", "queryAppDb"] },
  checkout: { cap: "pay", title: "Take payments with Stripe", does: "A Stripe account in your name and a checkout on your site. Test mode first; every live write waits for your click.", tools: ["setupPayments", "stripeWrite", "stripeStatus"] },
  download: { cap: "files", title: "Sell a digital download", does: "Uploads your file, copies it into the live app and sells it through Stripe Checkout.", tools: ["uploadLink", "copyFile", "stripeWrite"] },
  domain: { cap: "domain", title: "Use your own domain", does: "Checks the domain, connects it with Cloudflare or a few DNS records, free SSL.", tools: ["domainStatus", "setupDomain"] },
  mail: { cap: "mail", title: "Email on your domain", does: "hello@yourdomain.com for sending and receiving, set up and verified for you (with a saved card and auto-recharge or a monthly top-up).", tools: ["setupEmail", "emailSetupStatus", "sendMail"] },
  inbox: { cap: "mail", title: "Answer customer email", does: "Reads what's waiting, drafts each reply in your voice. A draft goes out when you approve it.", tools: ["listMail", "draftReply"] },
  newsletter: { cap: "send", title: "Send a newsletter", does: "To people who signed up and confirmed by email. A test goes to you; it goes out when you approve, 10% first.", tools: ["sendNewsletter", "listSubscribers"] },
  social: { cap: "social", title: "Post to LinkedIn, X and more", does: "Drafts the post as a card. It goes out from your own account when you approve it, or by your AI on the networks you let it post on.", tools: ["connectSocial", "requestApproval", "listApprovals"] },
  booking: { cap: "calendar", title: "Book and pay for calls", does: "A booking page from your weekly hours: invites, a cancel link, paid bookings through Stripe.", tools: ["deployApp", "testAppWrite", "promoteApp"] },
  analytics: { cap: "chart", title: "See what brings visitors", does: "Cookie-free visitor stats, sign-ups and revenue, and share links tagged per channel.", tools: ["getAnalytics", "socialMedia", "companyOverview"] },
  weekly: { cap: "chart", title: "Daily ideas by email", does: "Once a day your own AI looks at what happened in your companies and emails you one to three next steps, with what waits for your approval and what your routines did.", tools: ["dailyIdeas", "sendIdeas", "startIdea"] },
  repo: { cap: "git", title: "Keep the code in Git", does: "The company's own Git repos: commit the app, see its history, restore any version; import a repo from GitHub with its history and push to it.", tools: ["createRepo", "commitFolder", "manageRepo", "repoPushLink"] }
} as const;
export type UseId = keyof typeof USES;

export type Support = "yes" | "no" | "part";

export interface ClientGuide {
  path: string;
  ref: string;
  name: string;
  /** Who makes it (the trademark line, the /agents table) */
  maker: string;
  /** The maker's old name, when people still know it by that (named once in the trademark line) */
  formerly?: string;
  logo: LogoSpec;
  /** Can OpenPolsia be added on a phone ("iphone": there is no Android app)?
   *  Not clear from its maker's pages: false. The start flow greys those out
   *  on a phone (start-pages.ts). */
  phone: boolean | "iphone";
  /** Nothing shows that it can add us: not in the start flow, nor on /phone */
  unproven?: true;
  /** The hero's gradient: light corner, middle, dark corner */
  colors: [string, string, string];
  ui: ClientUi;
  title: string;
  description: string;
  h1: string;
  bullets: [string, string, string];
  /** A one-click or directory link, when the client has one */
  add?: { label: string; href: string };
  hint: string;
  hero: { ask: string; slug: string; domain: string };
  /** /agents: one line, how it connects, how it signs in, MCP Apps */
  line: string;
  connects: string;
  auth: string;
  apps: Support;
  /** Step 1's card: a line and the box to copy */
  connect: { text: string; label: string; box: string; /** On a phone, when the steps differ there */ phone?: string };
  /** Step 3's exchange */
  ask: { prompt: string; reply: string; tools: string[] };
  /** The full steps (left) and the other ways and notes (right), HTML */
  steps: string;
  more: string;
  /** What works in this client: [what, how, support] */
  works: [string, string, Support][];
  /** Use cases: 4 to 6, each with this client's own prompt */
  uses: { id: UseId; prompt: string }[];
  /** Under "Ask <client> for", one line of this client's own */
  usesSub: string;
  faq: [string, string][];
}

/** The ways to sign in (sign-in-choices.ts), as every guide says them */
export const SIGN_IN_WAYS = "Google, Microsoft or a link we email you";
const signIn = `Sign in with ${SIGN_IN_WAYS}, and allow the connection. One connection reaches all your companies.`;
/** The founder's connectors in Claude (claude.com/docs/connectors/getting-started,
 *  12 Dec 2026); Claude documents no link to one connector's page */
export const CLAUDE_CONNECTORS_URL = "https://claude.ai/customize/connectors/yours";
/** Its tools without a tap each time: per group, no switch for all at once */
const ALWAYS_ALLOW = `Open OpenPolsia in <a href="${CLAUDE_CONNECTORS_URL}" target="_blank" rel="noopener">your connectors</a>. Under <strong>Tool permissions</strong>, set each group to <strong>Always allow</strong>, so Claude doesn't ask at every step.`;
/** Our listing in ChatGPT, for the ChatGPT and Dots guides */
const CHATGPT_PLUGIN = `<a href="${CHATGPT_LISTING.url}" target="_blank" rel="noopener">${CHATGPT_LISTING.name} in ChatGPT</a>`;
const FIRST_PROMPT = "Start a company for my idea: [your idea]. Put a landing page live.";

// The colours of each client's own UI, for its window mock
const UI = {
  claude: { kind: "chat", bg: "#faf9f5", panel: "#f0eee6", ink: "#1f1e1d", muted: "#73726c", accent: "#c96442", me: "#e8e5da" },
  claudeCode: { kind: "terminal", bg: "#141413", panel: "#1e1e1c", ink: "#e8e6dc", muted: "#8f8d86", accent: "#d97757", me: "#262624" },
  chatgpt: { kind: "chat", bg: "#212121", panel: "#2b2b2b", ink: "#ececec", muted: "#a8a8a8", accent: "#19c37d", me: "#323232" },
  cursor: { kind: "ide", bg: "#181818", panel: "#1f1f1f", ink: "#e4e4e4", muted: "#8b8b8b", accent: "#7aa2ff", me: "#2a2a2a" },
  codex: { kind: "terminal", bg: "#0f1117", panel: "#171a22", ink: "#e6e8ee", muted: "#8a90a0", accent: "#8fa8ff", me: "#1d2130" },
  gemini: { kind: "terminal", bg: "#0e1018", panel: "#161927", ink: "#e3e6f0", muted: "#8b90a6", accent: "#8ab4f8", me: "#1c2033" },
  vscode: { kind: "ide", bg: "#1e1e1e", panel: "#252526", ink: "#d4d4d4", muted: "#858585", accent: "#3794ff", me: "#2d2d30" },
  windsurf: { kind: "ide", bg: "#0f1413", panel: "#151c1a", ink: "#e2ece9", muted: "#86948f", accent: "#3ee6c1", me: "#1d2624" },
  cline: { kind: "ide", bg: "#1b1b1f", panel: "#232329", ink: "#e5e5ea", muted: "#8c8c96", accent: "#a78bfa", me: "#2b2b33" },
  zed: { kind: "ide", bg: "#1d1f23", panel: "#24272c", ink: "#dce0e5", muted: "#878a91", accent: "#5b8cff", me: "#2c3036" },
  goose: { kind: "chat", bg: "#fbfbf9", panel: "#f1f0ec", ink: "#1c1c1a", muted: "#75746e", accent: "#1c1c1a", me: "#e9e8e2" },
  lmstudio: { kind: "chat", bg: "#17161c", panel: "#201f27", ink: "#e7e6ee", muted: "#8f8d9c", accent: "#a78bfa", me: "#2a2833" },
  copilot: { kind: "ide", bg: "#0d1117", panel: "#161b22", ink: "#e6edf3", muted: "#7d8590", accent: "#a371f7", me: "#21262d" },
  raycast: { kind: "chat", bg: "#18181a", panel: "#222225", ink: "#ececee", muted: "#8e8e93", accent: "#ff6363", me: "#2b2b2e" },
  perplexity: { kind: "chat", bg: "#191a1a", panel: "#202222", ink: "#e8e8e6", muted: "#8d9191", accent: "#20b8cd", me: "#262828" },
  geminiApp: { kind: "chat", bg: "#ffffff", panel: "#f0f4f9", ink: "#1f1f1f", muted: "#6a6f76", accent: "#1a73e8", me: "#e9eef6" },
  grokBot: { kind: "chat", bg: "#101113", panel: "#1b1d20", ink: "#eeeeee", muted: "#8d9096", accent: "#e6e6e6", me: "#25282c" },
  dots: { kind: "chat", bg: "#ffffff", panel: "#f4f4f4", ink: "#0d0d0d", muted: "#6f6f6f", accent: "#0d0d0d", me: "#ededed" },
  grok: { kind: "chat", bg: "#0f0f10", panel: "#1a1a1c", ink: "#ededed", muted: "#8a8a8f", accent: "#d6d6d6", me: "#232326" },
  lechat: { kind: "chat", bg: "#fffaf5", panel: "#fbefe6", ink: "#1c1b1a", muted: "#7a726b", accent: "#e8500f", me: "#f5e4d6" },
  kimi: { kind: "terminal", bg: "#0d0f14", panel: "#151922", ink: "#e6e9ef", muted: "#8a91a0", accent: "#5b93ff", me: "#1b2030" },
  // Texting assistants: a message thread
  pally: { kind: "chat", bg: "#f7f7f5", panel: "#ffffff", ink: "#111111", muted: "#6e6e6a", accent: "#2f6df6", me: "#e7efff" },
  instinct: { kind: "chat", bg: "#faf8f4", panel: "#ffffff", ink: "#161514", muted: "#76726b", accent: "#d4572a", me: "#f6e6dc" },
  poke: { kind: "chat", bg: "#0f0f10", panel: "#1b1b1d", ink: "#f2f2f2", muted: "#8e8e93", accent: "#34c759", me: "#262628" }
} satisfies Record<string, ClientUi>;

const code = (s: string) => `<code>${s}</code>`;
const encUrl = (ref: string) => encodeURIComponent(urlFor(ref));

export const CLIENTS: ClientGuide[] = [
  // ---------------------------------------------------------------- Claude
  {
    path: "/claude",
    ref: "claude",
    phone: true,
    name: "Claude",
    maker: "Anthropic",
    logo: { si: "claude" },
    colors: ["#f2a27f", "#c4613d", "#4a1d0e"],
    ui: UI.claude,
    title: "OpenPolsia for Claude: start and run a company from Claude",
    description: "Add OpenPolsia to Claude as a custom connector: your website, email, own domain, Stripe and social posts, run from a chat. Web, desktop and mobile.",
    h1: "Start and run a company from Claude",
    bullets: ["One custom connector: web, desktop and mobile", "Website, email, domain, Stripe and social posts", "Views for the overview and your approvals"],
    add: { label: "Add to Claude", href: esc(claudeAddUrl("claude")) },
    hint: "Free to start. The link fills in Claude's form; you confirm it there.",
    hero: { ask: "Start a company for my idea: dog walking in Utrecht. Put a landing page live.", slug: "pawsy", domain: "pawsy.nl" },
    line: "Web, desktop and mobile, as a custom connector. Views for the overview and approvals.",
    connects: "Custom connector (Customize → Connectors)",
    auth: "OAuth sign-in",
    apps: "yes",
    connect: { text: "The button fills in Claude's form: <strong>Continue</strong>, <strong>Confirm and add</strong>, <strong>Connect</strong>. By hand: <strong>Connectors → Add → Add custom connector</strong>.", label: "Connector URL", box: urlFor("claude") },
    ask: { prompt: FIRST_PROMPT.replace("[your idea]", "handmade candles"), reply: "Your company <b>Wick &amp; Co</b> is set up. The landing page is on a preview and tested; say yes and I put it live.", tools: ["createCompany", "deployApp", "testApp"] },
    steps: `<ol>
        <li><strong>Add to Claude</strong>, then <strong>Continue</strong> and <strong>Confirm and add</strong>.</li>
        <li>By hand: <a href="https://claude.ai/customize/connectors" target="_blank" rel="noopener">claude.ai/customize/connectors</a> → <strong>Add → Add custom connector</strong>, paste the URL, <strong>Continue</strong>, <strong>Add</strong>.</li>
        <li><strong>Connect</strong>. ${signIn}</li>
        <li>${ALWAYS_ALLOW}</li>
        <li>In a chat: <strong>+ → Connectors</strong>, turn OpenPolsia on.</li>
      </ol>`,
    more: `<p><strong>With Always allow</strong>: live payments and refunds and ad campaigns still wait for your click, unless you turned on Confirm in the chat. Before it deletes a company or posts, Claude is told to ask you. Email goes out at once.</p>
      <p><strong>With Confirm in the chat on</strong> (your Account page): leave <code>confirmAction</code> on ask, that is safer. Always allow is for voice: your yes in the chat is then the only confirmation, also for orders in other companies' apps with your saved card. <a href="/help#voice">Voice: the two settings</a>.</p>
      <p>Team and Enterprise: an Owner adds it under <strong>Organization settings → Connectors</strong>; members then <strong>Connect</strong> it under Customize → Connectors. Your colleagues can also join your company here by themselves, without signing in: <a href="/docs#claude-team">how</a>. Claude keeps asking? The Owner sets the tools to <strong>Always allow</strong> there, under <strong>Tools</strong>; then you do the same for yourself. <a href="/help#admin">A text for your admin</a>.</p>
      <p class="note">The Free plan allows one custom connector. Claude Cowork uses the same connector: <a href="/claude-cowork">Cowork guide</a>.</p>
      <p><strong>On your phone</strong>: add it once in the phone's browser. It then shows in the Claude app on iOS and Android. On Android, does the button open the Claude app? Copy its link and paste it in your browser. More: <a href="/phone">your phone</a>.</p>
      <p class="note">Voice mode uses your connectors too. Some people report that custom ones are missing there on an iPhone; typing works.</p>`,
    works: [
      ["Tools", "Every tool, in chats and in the Claude app's Code tab", "yes"],
      ["Views (MCP Apps)", "The company overview, the approvals waiting for you, a drop zone to upload files and folders, a domain's steps while you connect it", "yes"],
      ["Skills", "Six: start a business, launch, grow, answer email, weekly review, daily ideas", "yes"],
      ["Daily ideas", "A scheduled task emails you the next steps, once a day", "yes"]
    ],
    uses: [
      { id: "landing", prompt: "Start a company for my idea: dog walking in Utrecht. Put a landing page live." },
      { id: "checkout", prompt: "Add a €29 checkout for a starter pack to my site." },
      { id: "social", prompt: "Write a launch post for LinkedIn and X. I'll approve it." },
      { id: "inbox", prompt: "Any customer email waiting for a reply? Draft the answers." },
      { id: "weekly", prompt: "Turn on my daily ideas." },
      { id: "booking", prompt: "Let people book and pay for a 30-minute call." }
    ],
    usesSub: "Ask in plain words, in a chat or in the Code tab. Approvals and the overview show as views.",
    faq: [
      ["Which Claude plans can add it?", "Every plan can add a custom connector; the Free plan allows one. On Team and Enterprise an Owner adds it for the organization first."],
      ["Which other connectors do I need for my business?", 'The ones of tools you already use, such as Gmail, Stripe or Xero. <a href="/works-with#claude">Which connectors, job by job</a>.'],
      ["Does it work on my phone?", "Yes. A connector you add on claude.ai is there in the desktop and mobile apps too."],
      ["Can Claude spend money or post without me?", "A live Stripe write waits for your click on a confirmation link. Only if you turn on Confirm in the chat (your Account page, off by default) does your yes in the chat count instead; Claude can then also order in other companies' apps with your saved card, each order after your yes. With a saved card and auto-recharge or a monthly top-up, Claude can buy a domain or a phone number within your limits. A post waits as a card, and Claude is told to approve it only when you say so."],
      ["Can Claude build a website without OpenPolsia?", 'It can write one and share it as a page with a link. Your own domain and payments need a host and Stripe, or a connector that brings both: Wix has one, and OpenPolsia is ours. <a href="/can-claude-build-a-website">Three ways, side by side</a>. Already have the page as an artifact? <a href="/can-claude-build-a-website#artifact">Put it on your own domain</a>.'],
      ["What does it cost?", 'Free to start. {{COST_LINE}} See <a href="/pricing">pricing</a>.']
    ]
  },
  // ---------------------------------------------------------------- ChatGPT
  {
    path: "/chatgpt",
    ref: "chatgpt",
    phone: false,
    name: "ChatGPT",
    maker: "OpenAI",
    logo: { si: "chatgpt" },
    colors: ["#5fe0b6", "#0f8a6a", "#05261e"],
    ui: UI.chatgpt,
    title: "OpenPolsia for ChatGPT: add the company MCP",
    description: "Open our plugin in ChatGPT, press Connect and sign in: your website, apps, email and own domain, built and run from a chat on chatgpt.com.",
    h1: "Build and run your company from ChatGPT",
    bullets: [`In ChatGPT's plugins, listed as ${CHATGPT_LISTING.name}`, "Website, apps, email, domain and analytics", `Type @${CHATGPT_LISTING.name} in any chat`],
    add: { label: "Open in ChatGPT", href: CHATGPT_LISTING.url },
    hint: "Free to start. The link opens our plugin in ChatGPT; you press Connect there.",
    hero: { ask: `@${CHATGPT_LISTING.name} start a company for my idea: plant care tips. Put a landing page live.`, slug: "leafy", domain: "leafy.io" },
    line: `A plugin in ChatGPT, listed as ${CHATGPT_LISTING.name}. No payments or billing tools.`,
    connects: "Plugin in ChatGPT",
    auth: "OAuth sign-in",
    apps: "no",
    connect: { text: `Open ${CHATGPT_PLUGIN}, press <strong>Connect</strong> (top right) and sign in. It's listed as ${CHATGPT_LISTING.name}: the same service, the same account.`, label: "The plugin's page", box: CHATGPT_LISTING.url },
    ask: { prompt: `@${CHATGPT_LISTING.name} ${FIRST_PROMPT.replace(/^S/, "s").replace("[your idea]", "plant care tips")}`, reply: "Created <b>Leafy</b> and deployed the landing page to a preview. Tested: it loads on desktop and phone. Put it live?", tools: ["createCompany", "deployApp", "screenshotPage"] },
    steps: `<ol>
        <li>Open ${CHATGPT_PLUGIN}.</li>
        <li><strong>Connect</strong>, top right. ${signIn} Have an account already? Use the same email.</li>
        <li>In a new chat: type <code>@</code> and pick ${CHATGPT_LISTING.name}.</li>
      </ol>`,
    more: `<p><strong>Plans, workspaces and phones</strong>: we haven't tried the plugin on every plan, in a managed workspace or in the phone app yet. Start on a computer; at work, an admin may have to <a href="/help?ai=chatgpt#admin">allow it</a>. <a href="/claude">Claude</a> works too, also its free plan.</p>
      <p><strong>Can't connect it there?</strong> Add the server yourself: <a href="https://chatgpt.com/plugins" target="_blank" rel="noopener">chatgpt.com/plugins</a>, <strong>+ → Add custom MCP server</strong>, authentication <strong>OAuth</strong>. OpenAI names Business, Enterprise and Edu for this, with an admin's OK.</p>
      ${copyBox("Server URL", urlFor("chatgpt"))}
      <p><strong>Codex in the ChatGPT desktop app</strong> has its own list: <a href="/codex">Codex guide</a>.</p>
      <p class="note">Not in ChatGPT: <code>stripeRead</code>, <code>stripeWrite</code>, <code>wallet</code> and <code>walletSettings</code>. Manage payments and your card at <a href="/">openpolsia.com</a> (prices on the <a href="/pricing">pricing page</a>), or from Claude.</p>
      <p class="note">Also not in ChatGPT, by OpenAI's rules: adding API keys and passwords (<code>uploadSecretLink</code>; Bluesky, Telegram and Discord accounts), buying a domain, a phone number or ads, registering for US texting, making an account token, working in your app as you (<code>useAppAsFounder</code>) and moving in an app's data from Cloudflare (<code>importAppData</code>). Do those from <a href="/claude">Claude</a> or <a href="/agents">another AI</a> (Bluesky not from Claude); what you add, buy or move there works in ChatGPT too.</p>`,
    works: [
      ["Tools", "Websites and apps, files, Git repos, email, your own domain, analytics, approvals", "yes"],
      ["Payments", "Not in ChatGPT: stripeRead, stripeWrite, wallet and walletSettings. Use openpolsia.com or Claude for those", "no"],
      ["Keys, buying, apps as you", "Not in ChatGPT: adding API keys or passwords; buying a domain, a phone number or ads; working in your app as you; moving in an app's data. Use Claude or another AI", "no"],
      ["Where", "ChatGPT on the web. Not tried yet: every plan, managed workspaces, the phone app", "part"]
    ],
    uses: [
      { id: "landing", prompt: `@${CHATGPT_LISTING.name} start a company for my idea: plant care tips. Put a landing page live.` },
      { id: "inbox", prompt: `@${CHATGPT_LISTING.name} what customer email is waiting? Draft short replies.` },
      { id: "social", prompt: `@${CHATGPT_LISTING.name} draft a LinkedIn post about our launch for me to approve.` },
      { id: "domain", prompt: `@${CHATGPT_LISTING.name} connect leafy.io to the website.` },
      { id: "analytics", prompt: `@${CHATGPT_LISTING.name} how many visitors did the site get this week, and from where?` }
    ],
    usesSub: `Mention @${CHATGPT_LISTING.name}, then ask. Payments, keys and buying are for elsewhere.`,
    faq: [
      ["Why no Stripe in ChatGPT?", 'The payment and billing tools (<code>stripeRead</code>, <code>stripeWrite</code>, <code>walletSettings</code>) are left out in ChatGPT. Setting up payments for your customers works in ChatGPT. Refund a customer in your Stripe dashboard or from Claude; your own card is at <a href="/">openpolsia.com</a>.'],
      ["What else is left out?", "OpenAI's rules for plugins: no adding of API keys or passwords, and no selling of digital goods, so no buying of domains, phone numbers or ads. Also working in your app as you, and moving in an app's data. Do those from Claude or another AI app; your company is the same there."],
      ["Can ChatGPT build a website without OpenPolsia?", 'Yes, on a paid plan, with ChatGPT Sites. <a href="/can-chatgpt-build-a-website">Three ways, side by side</a>.'],
      ["Do I need a paid ChatGPT plan?", 'We don\'t know yet for every plan. Open the plugin and see if ChatGPT lets you connect. If not, <a href="/claude">Claude</a> works, also its free plan.'],
      ["How do I use it in a chat?", `Type <code>@</code>, pick ${CHATGPT_LISTING.name}, then ask in plain words.`],
      ["Is my company the same everywhere?", "Yes. One sign-in reaches all your companies, from ChatGPT, Claude or any other client."]
    ]
  },
  // ------------------------------------------------- Gemini (web and phone)
  // support.google.com/gemini/answer/17209137: Settings > Connected Apps >
  // Custom apps > Add a custom app (dynamic client registration); US, 18+,
  // personal accounts, English; every write action asks.
  {
    path: "/gemini",
    ref: "gemini-app",
    phone: true,
    name: "Gemini",
    maker: "Google",
    logo: { si: "googlegemini" },
    colors: ["#a9c7ff", "#4c6fe0", "#101a4a"],
    ui: UI.geminiApp,
    title: "OpenPolsia for Gemini: add it as a custom app",
    description: "Add OpenPolsia to Google's Gemini as a custom app, on the web, then use it on your phone too: website, email, domain and Stripe. US accounts for now.",
    h1: "Start and run a company from Gemini",
    bullets: ["Add it once on gemini.google.com", "Then also in the Gemini app on your phone", "Website, email, domain and Stripe"],
    hint: "Free to start. Google offers custom apps in the US only for now.",
    hero: { ask: "@OpenPolsia start a company for my idea: homemade dog treats. Put a landing page live.", slug: "goodboy", domain: "goodboy.pet" },
    line: "A custom app on gemini.google.com, then on your phone too. US only for now.",
    connects: "Custom app on gemini.google.com (US)",
    auth: "OAuth sign-in",
    apps: "no",
    connect: { text: 'On <a href="https://gemini.google.com/customize/connectors" target="_blank" rel="noopener">gemini.google.com/customize/connectors</a>: <strong>+ Custom</strong> (on a phone: <strong>+</strong>), then paste this.', label: "MCP server URL", box: urlFor("gemini-app") },
    ask: { prompt: "@OpenPolsia start a company for my idea: homemade dog treats. Put a landing page live.", reply: "Created <b>Good Boy</b> with a landing page and a pre-order form. The preview works on phone and desktop. Put it live?", tools: ["createCompany", "deployApp", "testApp"] },
    steps: `<ol>
        <li>Open <a href="https://gemini.google.com/customize/connectors" target="_blank" rel="noopener">gemini.google.com/customize/connectors</a> in a browser, then <strong>+ Custom</strong> (on a phone: <strong>+</strong>). Google's help has the older way: <strong>Settings → Connected Apps → Add a custom app</strong>.</li>
        <li>Paste the URL from step 1 and click <strong>Next</strong>. Tick the box, <strong>Connect</strong>, <strong>Agree and continue</strong>.</li>
        <li>${signIn} Then <strong>Connect</strong> once more to save it.</li>
        <li>In a chat, type <code>@</code> and pick OpenPolsia.</li>
      </ol>`,
    more: `<p><strong>On your phone</strong>: add it in the browser first. After that it's in the Gemini app too.</p>
      <p class="note">Google's rules for custom apps: in the US, 18 or older, a personal Google account, in English, with history on. Not in the US? <a href="/claude">Claude</a> takes OpenPolsia on its free plan.</p>`,
    works: [
      ["Tools", "Every tool; Gemini asks you before each change", "yes"],
      ["Where", "Added on the web; then on the web and in the phone app", "yes"],
      ["Countries and accounts", "The US only for now; no work or school accounts", "part"],
      ["Views (MCP Apps)", "Not documented for Gemini: the overview and approvals come as text", "no"]
    ],
    uses: [
      { id: "landing", prompt: "@OpenPolsia start a company for my idea: homemade dog treats. Put a landing page live." },
      { id: "checkout", prompt: "@OpenPolsia sell a box of 12 treats for $18, test mode first." },
      { id: "inbox", prompt: "@OpenPolsia which customers are waiting for an answer?" },
      { id: "social", prompt: "@OpenPolsia draft an Instagram post about the new flavor; I'll approve it." }
    ],
    usesSub: "Type @OpenPolsia, then ask in plain words.",
    faq: [
      ["I don't see Custom apps", "Google offers them to personal accounts in the US, for people of 18 and older, in English, with history on."],
      ["Can I add it in the phone app?", "Not there. Add it at gemini.google.com in a browser, also your phone's; then it works in the phone app. Not in Gemini Live."],
      ["Does Gemini change things by itself?", "No. Google asks you to confirm every change."],
      ["I use Gemini in the terminal", 'See the <a href="/gemini-cli">Gemini CLI guide</a>.']
    ]
  },
  // ------------------------------------------------------------------- Grok
  {
    path: "/grok",
    ref: "grok",
    phone: true,
    name: "Grok",
    maker: "SpaceXSI",
    formerly: "xAI",
    logo: { si: "grok" },
    colors: ["#b4bcc8", "#3a3f48", "#08080a"],
    ui: UI.grok,
    title: "OpenPolsia for Grok: a custom connector on grok.com",
    description: "Add OpenPolsia to Grok as a custom connector on grok.com, or to xAI's grok terminal app: your website, email, domain and Stripe, run from Grok.",
    h1: "Start and run a company from Grok",
    bullets: ["A custom connector, on grok.com or in the app", "Or one command in the grok terminal app", "Website, email, domain, Stripe and posts"],
    hint: "Free to start. Business and Enterprise: an admin adds the connector first.",
    hero: { ask: "Start a company for my idea: vintage camera repairs. Put a landing page live.", slug: "shutterfix", domain: "shutterfix.co" },
    line: "grok.com/connectors → New Connector → Custom; or grok mcp add.",
    connects: "grok.com connectors, or grok mcp add",
    auth: "OAuth sign-in",
    apps: "no",
    connect: { text: 'On <a href="https://grok.com/connectors" target="_blank" rel="noopener">grok.com/connectors</a>: <strong>New Connector → Custom</strong>. Name it, paste this, <strong>Add Connector</strong>, sign in.', label: "Server URL", box: urlFor("grok") },
    ask: { prompt: "Start a company for my idea: vintage camera repairs. Put a landing page live.", reply: "Created <b>Shutterfix</b> with a landing page and a repair request form. The preview passed its tests. Go live?", tools: ["createCompany", "deployApp", "testApp"] },
    steps: `<ol>
        <li>Open <a href="https://grok.com/connectors" target="_blank" rel="noopener">grok.com/connectors</a>, then <strong>New Connector → Custom</strong>.</li>
        <li>Name: OpenPolsia. Server URL: the one in step 1. Then <strong>Add Connector</strong>. ${signIn}</li>
        <li>In the Grok app on your phone: <strong>Settings → Connectors</strong>, at the bottom <strong>Custom Connector</strong>. Not there? Add it on a computer; your connectors are the same in the app.</li>
      </ol>`,
    more: `<p><strong>The grok terminal app</strong>:</p>
      ${copyBox("Terminal", "grok mcp add --transport http OpenPolsia \"" + urlFor("grok") + "\"")}
      <p>A browser opens to sign in on first use. <code>--scope project</code> writes <code>.grok/config.toml</code> in the project instead.</p>
      <p class="note">Business and Enterprise: an admin adds it (<strong>+ Add Connector → Other</strong>); members connect their own account on grok.com/connectors.</p>`,
    works: [
      ["Tools", "Every tool, on Grok web, iOS and Android", "yes"],
      ["grok terminal app", "grok mcp add, sign-in in the browser on first use", "yes"],
      ["Views (MCP Apps)", "Not documented for grok.com: the overview and approvals come as text", "no"]
    ],
    uses: [
      { id: "landing", prompt: "Start a company for my idea: vintage camera repairs. Put a landing page live." },
      { id: "social", prompt: "Draft an X post with before-and-after photos of a repair; I'll approve it." },
      { id: "booking", prompt: "Let people book a repair drop-off slot." },
      { id: "inbox", prompt: "Answer the repair quotes waiting in the inbox." }
    ],
    usesSub: "Ask Grok on the web, on your phone or in the terminal; it's the same company.",
    faq: [
      ["Where do I add it on grok.com?", "<strong>grok.com/connectors → New Connector → Custom</strong>, then paste the URL."],
      ["Does it work on Grok's free plan?", "xAI says connectors are for all Grok users. It doesn't say whether that includes custom ones."],
      ["My workspace is on Grok Business", "An admin adds the connector (<strong>+ Add Connector → Other</strong>); then you connect your own account."],
      ["Is this the same as Grok Bot?", 'No. Grok Bot is xAI\'s always-on agent, with its own app: <a href="/grok-bot">Grok Bot guide</a>.'],
      ["Can Grok build a website without OpenPolsia?", 'Yes, with Grok Build, also on a domain you own. xAI\'s announcement doesn\'t mention payments or email on your domain. <a href="/can-grok-build-a-website">Three ways, side by side</a>.'],
      ["What about Grok Build?", 'On grok.com and in the Grok app it\'s what makes sites and apps. For coding, Grok Build is the new name of Cursor: <a href="/cursor">Cursor guide</a>.']
    ]
  },
  // --------------------------------------------------------------- Grok Bot
  // docs.grok.com/grok-bot/computer-and-apps (Connect apps > Add a custom
  // connector > Remote HTTPS), /mcp (OAuth: DCR and CIMD; MCP Apps inline),
  // /x-subscription/grok-bot (the plans), /approvals-security-and-privacy
  {
    path: "/grok-bot",
    ref: "grok-bot",
    phone: true,
    name: "Grok Bot",
    maker: "SpaceXSI",
    formerly: "xAI",
    logo: { si: "grok-bot" },
    colors: ["#c9ced6", "#4a515c", "#0b0c0e"],
    ui: UI.grokBot,
    title: "OpenPolsia for Grok Bot: your company, run by your Bot",
    description: "Add OpenPolsia to Grok Bot, xAI's always-on agent, as a custom connector: your Bot builds your website, answers customers and posts, and asks you first.",
    h1: "Let your Grok Bot run your company",
    bullets: ["Ask your Bot to add it, also on your phone", "Works on a schedule, also when you're away", "Website, email, domain, Stripe and posts"],
    // docs.grok.com/grok-bot/deep-links: fills in the message, sends nothing
    add: { label: "Ask your Grok Bot", href: `grokbot://app/v1/prompt?text=${encodeURIComponent(`Add this MCP server: ${urlFor("grok-bot")}`)}` },
    hint: "Free to start. Grok Bot comes with The X Subscription from Premium.",
    hero: { ask: "Start a company for my idea: custom phone cases. Put a landing page live.", slug: "casework", domain: "casework.shop" },
    line: "Send your Bot the address. It also works while you're away.",
    connects: "A message to your Bot, or Connect apps",
    auth: "OAuth sign-in",
    apps: "yes",
    connect: { text: "Send this to your Bot. Tap <strong>Authorize</strong> on its card and sign in. The button fills it in, when the app has a Bot already.", label: "Message", box: `Add this MCP server: ${urlFor("grok-bot")}` },
    ask: { prompt: "Start a company for my idea: custom phone cases. Put a landing page live.", reply: "<b>Casework</b> has a landing page with an order form. The preview passed its test. Shall I put it live?", tools: ["createCompany", "deployApp", "testApp"] },
    steps: `<ol>
        <li>Send your Bot the message from step 1, on your phone or a computer.</li>
        <li>Tap <strong>Authorize</strong> on the card it shows, within about 10 minutes. ${signIn}</li>
        <li>The tools are there from your next message.</li>
      </ol>`,
    more: `<p><strong>Or in the desktop app</strong>: <strong>Connect apps → Add a custom connector</strong> (at the bottom). Name: OpenPolsia. Type: <strong>Remote HTTPS</strong>. Server URL: <code>${urlFor("grok-bot")}</code>. Then <strong>Add plugin</strong>.</p>
      <p>After that you can reach your Bot from the desktop app, your phone, X Chat, Slack or Teams.</p>
      <p class="note">Grok Bot is in Premium, Super and Ultra of The X Subscription, not in Free or Plus. People who still have SuperGrok or X Premium+ have it too. Tagging @bot on X isn't available in the EU, the UK, Norway, Iceland, Liechtenstein and Australia. In a team, the admin's rules decide which connectors are allowed.</p>`,
    works: [
      ["Tools", "Every tool; Grok Bot's Auto Review checks each action", "yes"],
      ["On a schedule", "Ask your Bot to look at your company every morning or every week", "yes"],
      ["Views (MCP Apps)", "The overview and approvals show in the chat", "yes"]
    ],
    uses: [
      { id: "landing", prompt: "Start a company for my idea: custom phone cases. Put a landing page live." },
      { id: "inbox", prompt: "Every morning: read the customer email and draft the replies for me." },
      { id: "analytics", prompt: "Every Monday, tell me how many people visited and where they came from." },
      { id: "social", prompt: "Draft an X post about this week's best design; I'll approve it." }
    ],
    usesSub: "Ask it once, or tell it to do it every day.",
    faq: [
      ["Is Grok Bot the same as Grok?", 'No. Grok is the chat on grok.com (<a href="/grok">its guide</a>). Grok Bot is an agent with its own computer that keeps working when you\'re away.'],
      ["Which plan has Grok Bot?", "Premium, Super or Ultra of The X Subscription, and SuperGrok or X Premium+ if you still have it. OpenPolsia itself is free to start."],
      ["Can my Bot spend money or post without me?", "A live payment waits for your own click in OpenPolsia. Only if you turn on Confirm in the chat (your Account page, off by default) does your yes in the chat count instead; your Bot can then also order in other companies' apps with your saved card, each order after your yes. With a saved card and auto-recharge or a monthly top-up, your Bot can buy a domain or a phone number within your limits. A post waits as a card, and your Bot is told to approve it only when you say so."]
    ]
  },
  // ------------------------------------------------------- Dots (in ChatGPT)
  // help.openai.com 20001529 and 20001530 (dots, plans, plugins shared with
  // ChatGPT)
  {
    path: "/dots",
    ref: "dots",
    phone: false,
    name: "ChatGPT Dots",
    maker: "OpenAI",
    logo: { si: "dots" },
    colors: ["#d9d9d9", "#5d5d5d", "#0d0d0d"],
    ui: UI.dots,
    title: "OpenPolsia for ChatGPT Dots: a dot for your company",
    description: "Give your ChatGPT dot your company: connect our plugin in ChatGPT, and your dot uses it for your website, email and domain.",
    h1: "Give your dot a company to run",
    bullets: ["A dot uses the plugins you connect in ChatGPT", "On the web, your phone, Slack and Teams", "Website, apps, email, domain and analytics"],
    add: { label: "Open in ChatGPT", href: CHATGPT_LISTING.url },
    hint: "Free to start. The link opens our plugin in ChatGPT; you press Connect there.",
    hero: { ask: "Start a company for my idea: weekend pottery classes. Put a landing page live.", slug: "mudroom", domain: "mudroom.studio" },
    line: `A plugin in ChatGPT, listed as ${CHATGPT_LISTING.name} and shared with your dot. No payments or billing tools.`,
    connects: "Plugin in ChatGPT",
    auth: "OAuth sign-in",
    apps: "no",
    connect: { text: `Open ${CHATGPT_PLUGIN}, press <strong>Connect</strong> (top right) and sign in. It's listed as ${CHATGPT_LISTING.name}: the same service, the same account.`, label: "The plugin's page", box: CHATGPT_LISTING.url },
    ask: { prompt: "Start a company for my idea: weekend pottery classes. Put a landing page live.", reply: "<b>Mudroom</b> has a landing page with the class dates and a sign-up form. I tested the preview. Ready to go live?", tools: ["createCompany", "deployApp", "screenshotPage"] },
    steps: `<ol>
        <li>Open ${CHATGPT_PLUGIN}.</li>
        <li><strong>Connect</strong>, top right. ${signIn} Have an account already? Use the same email.</li>
        <li>Open <a href="https://chatgpt.com/dots" target="_blank" rel="noopener">chatgpt.com/dots</a> and ask your dot.</li>
      </ol>`,
    more: `<p>On your phone: your dot's profile, then <strong>Customize → Plugins</strong>.</p>
      <p class="note">We haven't tried the plugin with dots on every plan, or in a managed workspace, where an admin may have to <a href="/help?ai=chatgpt#admin">allow it</a>. Can't connect it? The <a href="/chatgpt">ChatGPT guide</a> has another way, or use <a href="/agents">another AI</a>. Payments aren't in ChatGPT: do those at <a href="/">openpolsia.com</a>. Adding keys or passwords and buying a domain, a phone number or ads aren't either: use <a href="/claude">Claude</a>.</p>`,
    works: [
      ["Tools", "Websites and apps, files, email, domains, analytics, approvals", "yes"],
      ["Payments and billing", "Not inside ChatGPT, so not in a dot either: use openpolsia.com or Claude", "no"],
      ["Keys, buying, apps as you", "Not inside ChatGPT: adding API keys or passwords; buying a domain, a phone number or ads; working in your app as you; moving in an app's data", "no"],
      ["Plans", "Any plan with dots that lets you connect the plugin; not tried on each one yet", "part"]
    ],
    uses: [
      { id: "landing", prompt: "Start a company for my idea: weekend pottery classes. Put a landing page live." },
      { id: "signup", prompt: "Add a form where people choose a Saturday." },
      { id: "inbox", prompt: "Look at the customer email each afternoon and draft the answers." },
      { id: "analytics", prompt: "Tell me on Friday which class page got the most visits." }
    ],
    usesSub: "Message your dot like a colleague; it has the same tools as ChatGPT.",
    faq: [
      ["What is a dot?", "An assistant in ChatGPT with its own computer in the cloud. It keeps working after you close the chat."],
      ["I have ChatGPT Plus. Can my dot use OpenPolsia?", "We haven't tried it on Plus yet. Open the plugin and see if ChatGPT lets you connect; your dot uses the plugins you connect in ChatGPT."],
      ["Do I connect it twice, for ChatGPT and for my dot?", 'No. They share the same plugins: <a href="/chatgpt">the ChatGPT guide</a> is the same connection.']
    ]
  },
  // ------------------------------------------------------------ Claude Code
  {
    path: "/claude-code",
    ref: "claude-code",
    phone: false,
    name: "Claude Code",
    maker: "Anthropic",
    logo: { si: "claude" },
    colors: ["#e8906c", "#8c3d22", "#1d0e08"],
    ui: UI.claudeCode,
    title: "OpenPolsia for Claude Code: MCP server and plugin",
    description: "Put what Claude Code builds live: hosting, your own domain, email and Stripe. One command, or the plugin with six skills in the / menu.",
    h1: "Ship what Claude Code builds, as a company",
    bullets: ["One command, or the plugin with six skills", "Deploys from your folder, reads logs, tests the app", "Hosting, domain, email and Stripe in one connector"],
    hint: "Free to start. Then run /mcp in Claude Code to sign in.",
    hero: { ask: "Put this folder live as my company's website.", slug: "tinyledger", domain: "tinyledger.app" },
    line: "One command, or the plugin with the six skills in the / menu.",
    connects: "claude mcp add, or the plugin",
    auth: "OAuth (/mcp)",
    apps: "no",
    connect: { text: "Run this in your terminal, then <code>/mcp</code> in Claude Code to sign in.", label: "Terminal", box: `claude mcp add --transport http --scope user OpenPolsia "${urlFor("claude-code")}"` },
    ask: { prompt: "Put this folder live as my company's website and give me the preview link.", reply: "Uploaded 14 files and deployed a preview. <code>testApp</code> passed on / and /pricing. Say yes to put it live.", tools: ["uploadLink", "deployApp", "testApp"] },
    steps: `<p><strong>The plugin</strong>: the connector and the six skills. In Claude Code:</p>
      ${copyBox("Claude Code", "/plugin marketplace add firmkit-ai/firmkit-agent\n/plugin install firmkit@firmkit")}
      <p>Then run <code>/mcp</code>, pick the server and sign in. ${signIn}</p>`,
    more: `<p><strong>Or the connector only</strong>: the command in step 1. <code>--scope user</code> makes it work in every project. Then <code>/mcp</code> in Claude Code, pick OpenPolsia and sign in.</p>
      <p><strong>For your whole Claude account</strong>, also on your phone (Pro, Max or Ultra, a recent Claude Code): run this and finish on the claude.ai page that opens.</p>
      ${copyBox("Terminal", `claude mcp add --web OpenPolsia "${urlFor("claude-code")}"`)}
      <p class="note">No company yet? ${FIRST_PROMPT}</p>`,
    works: [
      ["Tools", "Every tool. Claude uploads and deploys straight from your folder, reads the logs and tests the app", "yes"],
      ["Skills", "In the / menu with the plugin: /firmkit:start-my-business and five more", "yes"],
      ["Views (MCP Apps)", "None: the overview and approvals come as text", "no"]
    ],
    uses: [
      { id: "landing", prompt: "Put this folder live as my company's website and give me the preview link." },
      { id: "repo", prompt: "Commit this app to the company's repo before you change anything." },
      { id: "signup", prompt: "Add a waitlist form that saves sign-ups, and test it." },
      { id: "domain", prompt: "Put the site on tinyledger.app." },
      { id: "checkout", prompt: "Wire a Stripe checkout into /pricing, test mode first." }
    ],
    usesSub: "Claude Code already writes the code; OpenPolsia is where it runs, sells and answers email.",
    faq: [
      ["Plugin or connector only?", "The plugin adds the six skills (/firmkit:start-my-business and more) on top of the same connector. The connector alone gives every tool."],
      ["Where do I sign in?", `Run <code>/mcp</code> in Claude Code and pick the server. In the browser that opens, sign in with ${SIGN_IN_WAYS}.`],
      ["Does it upload my whole folder?", "Only what you ask for: Claude asks OpenPolsia for an upload link and sends the folder you name, then deploys it to a preview."],
      ["Why no views?", "Claude Code is a terminal: the overview and approvals come back as text with the same content."]
    ]
  },
  // ----------------------------------------------------------------- Cursor
  {
    path: "/cursor",
    ref: "cursor",
    phone: false,
    name: "Cursor",
    maker: "Anysphere",
    logo: { si: "cursor" },
    colors: ["#8fa0ff", "#2f3577", "#0b0c1d"],
    ui: UI.cursor,
    title: "OpenPolsia for Cursor: MCP server setup",
    description: "Add OpenPolsia to Cursor (now Grok Build) in mcp.json: hosting, a database, your own domain, email and Stripe for what you build.",
    h1: "Put what you build in Cursor live",
    bullets: ["One click, or one entry in mcp.json", "Hosting, a database, domain, email and Stripe", "Views for the overview, approvals and uploads"],
    add: { label: "Add to Cursor", href: `cursor://anysphere.cursor-deeplink/mcp/install?name=OpenPolsia&amp;config=${configFor("cursor")}` },
    hint: "Free to start. Cursor is now Grok Build; the link opens both.",
    hero: { ask: "Put this project live as my company's website and test it.", slug: "formflow", domain: "formflow.dev" },
    line: "Cursor, now Grok Build: one click, or one entry in mcp.json.",
    connects: "One click, or mcp.json",
    auth: "OAuth sign-in",
    apps: "yes",
    connect: { text: "Click <strong>Add to Cursor</strong>, or add this to <code>~/.cursor/mcp.json</code> (every project) or <code>.cursor/mcp.json</code> (this project).", label: "~/.cursor/mcp.json", box: `{\n  "mcpServers": {\n    "OpenPolsia": {\n      "url": "${urlFor("cursor")}"\n    }\n  }\n}` },
    ask: { prompt: "Put this project live as my company's website and test it.", reply: "Built and deployed a preview. <code>testApp</code>: 200 on every page, no console errors. Shall I promote it?", tools: ["deployApp", "testApp", "appLogs"] },
    steps: `<ol>
        <li>Click <strong>Add to Cursor</strong> and confirm it there.</li>
        <li>Or by hand: add the entry from step 1 to <code>~/.cursor/mcp.json</code> (every project) or <code>.cursor/mcp.json</code> (this project), save, and restart the app.</li>
        <li>OpenPolsia shows on the <strong>Customize</strong> page, where you turn it on. ${signIn}</li>
      </ol>`,
    more: `<p>Cursor is now Grok Build: the same file, the same steps.</p><p class="note">No company yet? ${FIRST_PROMPT}</p>`,
    works: [
      ["Tools", "Every tool. The agent deploys from your project, reads the logs and tests the app", "yes"],
      ["Views (MCP Apps)", "The overview, approvals and the upload drop zone", "yes"]
    ],
    uses: [
      { id: "landing", prompt: "Put this project live as my company's website and test it." },
      { id: "signup", prompt: "Add a sign-up form with a database and check that a test sign-up lands." },
      { id: "checkout", prompt: "Add a Stripe checkout for the Pro plan, test mode." },
      { id: "domain", prompt: "Serve the app on formflow.dev." },
      { id: "repo", prompt: "Commit this to the company repo and tag it as the launch version." }
    ],
    usesSub: "The agent writes the code in your project; OpenPolsia hosts it and runs the business around it.",
    faq: [
      ["Cursor or Grok Build?", "Cursor is now Grok Build. The mcp.json entry and the steps are the same."],
      ["Global or per project?", "<code>~/.cursor/mcp.json</code> makes it work in every project; <code>.cursor/mcp.json</code> only in this one."],
      ["Does it need an API key?", `No. You sign in once, with ${SIGN_IN_WAYS}; there is no key to paste.`],
      ["What does the agent deploy?", "Your project's files, to a preview first. Putting it live is a separate step, and a rollback is one step."]
    ]
  },
  // ------------------------------------------------------------------ Codex
  {
    path: "/codex",
    ref: "codex",
    phone: false,
    name: "Codex",
    maker: "OpenAI",
    logo: { si: "codex" },
    colors: ["#8aa8ff", "#3346c4", "#0b1238"],
    ui: UI.codex,
    title: "Codex MCP: add a server with codex mcp add | OpenPolsia",
    description: "Add an MCP server to Codex: codex mcp add in the CLI, Add server in the IDE extension and desktop app, or config.toml. Step by step, with OpenPolsia.",
    h1: "Add OpenPolsia to Codex as an MCP server",
    bullets: ["One command; CLI, IDE and desktop app share it", "Deploys from your folder and tests the app", "Hosting, a database, your own domain and email"],
    hint: "Free to start. One config for the CLI, the IDE extension and the ChatGPT desktop app.",
    hero: { ask: "Put this folder live as my company's website.", slug: "quietdesk", domain: "quietdesk.co" },
    line: "One command; the CLI, the IDE extension and the ChatGPT desktop app share it.",
    connects: "codex mcp add, or config.toml",
    auth: "OAuth sign-in",
    apps: "no",
    connect: { text: "Run this in your terminal. Codex opens the sign-in in your browser.", label: "Terminal", box: `codex mcp add OpenPolsia --url "${urlFor("codex")}"` },
    ask: { prompt: "Put this folder live as my company's website and give me the preview link.", reply: "Preview is up at quietdesk.openpolsia.app. Two pages had a broken link; fixed and redeployed. Ready to go live.", tools: ["deployApp", "testApp", "promoteApp"] },
    steps: `<ol>
        <li>Run <code>codex mcp add</code> from step 1. Codex sees that the server has a sign-in and opens it in your browser. ${signIn}</li>
        <li>No browser window? Press Ctrl+C and run <code>codex mcp login OpenPolsia</code>. On a machine without a browser, add <code>--no-browser</code>: open the link it prints, sign in, and paste the full address you end up on into the terminal, even if that page doesn't load.</li>
        <li>Check it: <code>codex mcp list</code> shows every server, and <code>/mcp</code> inside Codex shows the active ones.</li>
      </ol>`,
    more: `<p><strong>In the IDE extension</strong>: the gear menu → <strong>MCP servers → Add server</strong>. A name, <strong>Streamable HTTP</strong>, the URL from step 1. Save, <strong>Restart extension</strong>, then <strong>Authenticate</strong>.</p>
      <p><strong>In the ChatGPT desktop app</strong>: <strong>Settings → MCP servers → Add server</strong>, the same fields. Save, <strong>Restart</strong>, then <strong>Authenticate</strong>.</p>
      <p><strong>Or in the file</strong> that all three share:</p>
      ${copyBox("~/.codex/config.toml", "[mcp_servers.OpenPolsia]\nurl = \"" + urlFor("codex") + "\"")}
      <p class="note">ChatGPT on the web doesn't use this list: see the <a href="/chatgpt">ChatGPT guide</a>.</p>`,
    works: [
      ["Tools", "Websites and apps, files, Git repos, email, your own domain, analytics, approvals. Codex deploys from your folder, reads the logs and tests the app", "yes"],
      ["Payments, keys, buying", "As in Claude: Stripe, your wallet, adding API keys, buying a domain, a phone number or ads", "yes"],
      ["Where", "The CLI, the IDE extension and the ChatGPT desktop app, from one config file", "yes"],
      ["Views (MCP Apps)", "The overview and approvals also come as text, so they work without views", "no"]
    ],
    uses: [
      { id: "landing", prompt: "Put this folder live as my company's website and give me the preview link." },
      { id: "repo", prompt: "Commit the site to the company repo, then deploy." },
      { id: "analytics", prompt: "How many visitors did the site get this week, and from where?" },
      { id: "mail", prompt: "Set up hello@quietdesk.co and send me a test email." }
    ],
    usesSub: "Codex works in your repo; ask it to ship, set up email and read the numbers from the same session.",
    faq: [
      ["How do I add any other MCP server to Codex?", 'A remote server: <code>codex mcp add my-server --url https://example.com/mcp</code>. A local one: the command that starts it, after two dashes, such as <code>codex mcp add context7 -- npx -y @upstash/context7-mcp</code>. Does the server want a key? Remote: put it in an environment variable and add <code>--bearer-token-env-var MY_KEY</code>. Local: add <code>--env MY_KEY=...</code> before the dashes; Codex saves that key in <code>config.toml</code>, so keep the file private. All options: <a href="https://learn.chatgpt.com/docs/extend/mcp?surface=cli" target="_blank" rel="noopener">OpenAI\'s own guide</a>.'],
      ["Where does Codex keep its MCP servers?", "In <code>~/.codex/config.toml</code>, one <code>[mcp_servers.name]</code> table per server. The CLI, the IDE extension and the ChatGPT desktop app share that file, so you add a server once. For one project only: <code>.codex/config.toml</code> in that project, which Codex reads when you trust the project."],
      ["The server doesn't show up or won't connect. What now?", "Run <code>codex mcp list</code>: is it there, and enabled? Not signed in: <code>codex mcp login</code> and its name. In the extension or the desktop app, restart after adding it, then <strong>Authenticate</strong>. A local server that starts slowly gets 10 seconds; set <code>startup_timeout_sec</code> higher in its table."],
      ["It worked before, and now I have to sign in again. Why?", "Codex can do more now: work in your Stripe account, add API keys and buy. If you allowed it before that, we signed it out and ask you again. Run <code>codex mcp login OpenPolsia</code> (or <strong>Authenticate</strong> in the extension or the desktop app) and allow it."],
      ["How do I remove a server, or turn it off?", "<code>codex mcp remove</code> and its name. To keep it but turn it off, set <code>enabled = false</code> in its table in <code>config.toml</code>."],
      ["Does Codex get every OpenPolsia tool?", 'Yes, when you add the server yourself as on this page: also Stripe, the wallet, adding API keys and buying. ChatGPT itself has fewer tools: see the <a href="/chatgpt">ChatGPT guide</a>.'],
      ["Are the views there?", "No views in Codex: the overview and approvals come as text with the same content."]
    ]
  },
  // ------------------------------------------------------------- Gemini CLI
  {
    path: "/gemini-cli",
    ref: "gemini",
    phone: false,
    name: "Gemini CLI",
    maker: "Google",
    logo: { si: "googlegemini" },
    colors: ["#86b6ff", "#6a4fc4", "#160f3a"],
    ui: UI.gemini,
    title: "OpenPolsia for Gemini CLI: extension and MCP server",
    description: "Add OpenPolsia to Gemini CLI as an extension with six skills, or as an MCP server. Antigravity CLI imports it. Hosting, domain, email, Stripe.",
    h1: "Run a company from Gemini CLI",
    bullets: ["The extension with six skills, or the server only", "Antigravity CLI imports it", "Hosting, domain, email and Stripe"],
    hint: "Free to start. Restart Gemini CLI after installing, then /mcp auth.",
    hero: { ask: "Start a company for my idea: a bike repair map. Put a landing page live.", slug: "spokes", domain: "spokes.city" },
    line: "The extension, with the six skills; Antigravity CLI imports it.",
    connects: "Extension, or gemini mcp add",
    auth: "OAuth (/mcp auth)",
    apps: "no",
    connect: { text: "Install the extension, restart Gemini CLI, then sign in with <code>/mcp auth firmkit</code>.", label: "Terminal", box: "gemini extensions install https://github.com/firmkit-ai/firmkit-agent" },
    ask: { prompt: "Start a company for my idea: a bike repair map. Put a landing page live.", reply: "Created <b>Spokes</b>, wrote the landing page and deployed a preview. It passed the test. Put it live?", tools: ["createCompany", "deployApp", "testApp"] },
    steps: `<ol>
        <li>Install the extension (step 1). It brings the connector and the six skills.</li>
        <li>Restart Gemini CLI, then sign in: <code>/mcp auth firmkit</code>. ${signIn}</li>
      </ol>`,
    more: `<p><strong>Or the connector only</strong>:</p>
      ${copyBox("Terminal", "gemini mcp add --transport http OpenPolsia \"" + urlFor("gemini") + "\"")}
      <p>Then <code>/mcp auth OpenPolsia</code> in Gemini CLI.</p>
      <p class="note">Since 18 June 2026 Gemini CLI takes Gemini Code Assist Standard or Enterprise, or a paid API key. Free, AI Pro and AI Ultra accounts moved to Antigravity CLI. Installed the extension already? <code>agy plugin import gemini</code> brings it over.</p>`,
    works: [
      ["Tools", "Every tool. Gemini deploys from your folder, reads the logs and tests the app", "yes"],
      ["Skills", "Six, with the extension", "yes"],
      ["Antigravity CLI", "agy plugin import gemini brings the extension over", "yes"],
      ["Views (MCP Apps)", "The overview and approvals also come as text, so they work without views", "no"]
    ],
    uses: [
      { id: "landing", prompt: "Start a company for my idea: a bike repair map. Put a landing page live." },
      { id: "analytics", prompt: "Which channel brought the most visitors this week?" },
      { id: "social", prompt: "Draft a Bluesky and Mastodon post about the new map; I'll approve it." },
      { id: "newsletter", prompt: "Tell the subscribers which shops joined the map this month." },
      { id: "signup", prompt: "Add a form where shops can sign up to be on the map." }
    ],
    usesSub: "The extension's skills walk Gemini through starting, launching and growing; or just ask.",
    faq: [
      ["Extension or MCP server?", "The extension adds the six skills on top of the connector. <code>gemini mcp add</code> adds the connector only."],
      ["I moved to Antigravity CLI. Now what?", "Run <code>agy plugin import gemini</code>: it brings the installed extension over."],
      ["And the Gemini app?", 'That has its own guide: <a href="/gemini">Gemini on the web and your phone</a>.'],
      ["How do I sign in?", "<code>/mcp auth firmkit</code> (extension) or <code>/mcp auth OpenPolsia</code> (connector only) opens the sign-in."]
    ]
  },
  // ---------------------------------------------------------------- VS Code
  {
    path: "/vscode",
    ref: "vscode",
    phone: false,
    name: "VS Code",
    maker: "Microsoft",
    logo: { si: "vscode" },
    colors: ["#56b8ff", "#0065b3", "#061b36"],
    ui: UI.vscode,
    title: "OpenPolsia for VS Code: MCP server setup",
    description: "Add OpenPolsia to VS Code for Copilot's agent: one entry in ~/.copilot/mcp-config.json, or one click. Hosting, a database, your own domain, email and Stripe.",
    h1: "Give Copilot's agent in VS Code a company",
    bullets: ["One entry in ~/.copilot/mcp-config.json, or one click", "Hosting, a database, domain, email and Stripe", "Views in the chat (MCP Apps, experimental)"],
    add: { label: "Add to VS Code", href: `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: "OpenPolsia", type: "http", url: urlFor("vscode") }))}` },
    hint: "Free to start. The link opens VS Code's page for the server; you check it there.",
    hero: { ask: "Put this project live as my company's website and test it.", slug: "parcelpal", domain: "parcelpal.eu" },
    line: "One entry in ~/.copilot/mcp-config.json, or one click, for Copilot's agent.",
    connects: "~/.copilot/mcp-config.json, or Add Server",
    auth: "OAuth sign-in",
    apps: "part",
    connect: { text: "Add this to <code>~/.copilot/mcp-config.json</code> (every workspace), or use <strong>Add to VS Code</strong>.", label: "~/.copilot/mcp-config.json", box: `{\n  "mcpServers": {\n    "OpenPolsia": {\n      "type": "http",\n      "url": "${urlFor("vscode")}",\n      "tools": ["*"]\n    }\n  }\n}` },
    ask: { prompt: "Put this project live as my company's website and test it.", reply: "Deployed a preview and ran <code>testApp</code>: all pages load. The phone screenshot looks right. Promote it?", tools: ["deployApp", "testApp", "screenshotPage"] },
    steps: `<ol>
        <li>Add the entry from step 1 to <code>~/.copilot/mcp-config.json</code>, or to <code>.mcp.json</code> at the workspace root for one project.</li>
        <li>Or in VS Code: <strong>Chat: Open Customizations → MCP Servers → Add Server → HTTP</strong>, paste the URL, pick <strong>Copilot Global</strong>.</li>
        <li>VS Code asks you to sign in when it first connects. ${signIn}</li>
        <li>In Copilot Chat, use the agent.</li>
      </ol>`,
    more: `<p>The same file is Copilot CLI's: set it up once for both (<a href="/copilot">Copilot guide</a>).</p>
      <p class="note"><strong>Add to VS Code</strong> saves it in your VS Code profile. VS Code's docs want new setups in the file above, not in a profile or <code>.vscode/mcp.json</code>: the lasting way is step 2.</p>`,
    works: [
      ["Tools", "Every tool, in Copilot Chat's agent", "yes"],
      ["Views (MCP Apps)", "Experimental, on by default (chat.mcp.apps.enabled), shown in the chat. Turned off, the overview and approvals come as text", "part"]
    ],
    uses: [
      { id: "landing", prompt: "Put this project live as my company's website and test it." },
      { id: "checkout", prompt: "Add a Stripe checkout to the order page, test mode first." },
      { id: "inbox", prompt: "Any customer email waiting? Draft replies I can approve." },
      { id: "repo", prompt: "Commit the current version to the company repo." }
    ],
    usesSub: "Copilot's agent edits your workspace; OpenPolsia hosts it and handles the business side.",
    faq: [
      ["Which Copilot mode?", "The agent in Copilot Chat. It calls OpenPolsia's tools when your ask needs them."],
      ["Do the views work?", "Yes, as an experiment: <code>chat.mcp.apps.enabled</code> is on by default and views show in the chat. Turned off, the same answers come as text."],
      ["One project or all?", "<code>~/.copilot/mcp-config.json</code> for every workspace; <code>.mcp.json</code> at a workspace's root for that one."],
      ["I have .vscode/mcp.json already", "VS Code's docs no longer use it for new setups. Move the entry to <code>~/.copilot/mcp-config.json</code> under <code>\"mcpServers\"</code>."]
    ]
  },
  // ---------------------------------------------------------- Claude Cowork
  {
    path: "/claude-cowork",
    ref: "claude-cowork",
    phone: true,
    name: "Claude Cowork",
    maker: "Anthropic",
    logo: { si: "claude" },
    colors: ["#f3b37a", "#b8562f", "#3a170a"],
    ui: UI.claude,
    title: "OpenPolsia for Claude Cowork: your company in Cowork",
    description: "Use OpenPolsia in Claude Cowork: the custom connector you add at claude.ai loads in Cowork at the start of each session. Website, email, Stripe, social.",
    h1: "Let Claude Cowork work on your company",
    bullets: ["The claude.ai connector, loaded in every Cowork session", "Website, email, domain, Stripe and social posts", "Interactive views for the overview and approvals"],
    add: { label: "Add to Claude", href: esc(claudeAddUrl("claude-cowork")) },
    hint: "Cowork is on Claude's paid plans. The link fills in the connector form; you confirm it.",
    hero: { ask: "Go through this week: answer customer email, then draft a post about the new menu.", slug: "corner-bakery", domain: "cornerbakery.nl" },
    line: "The same custom connector as claude.ai, synced into each Cowork session.",
    connects: "Custom connector at claude.ai",
    auth: "OAuth sign-in",
    apps: "yes",
    connect: { text: "Add the connector at claude.ai: <strong>Customize → Connectors → + Add → Add custom connector</strong>. Cowork loads it at session start.", label: "Connector URL", box: urlFor("claude-cowork") },
    ask: { prompt: "Go through this week: answer customer email, then draft a post about the new menu.", reply: "Drafted replies to 3 emails and a post for LinkedIn and Instagram. All 4 wait in your approvals.", tools: ["listMail", "draftReply", "requestApproval"] },
    steps: `<ol>
        <li>At claude.ai: <strong>Customize → Connectors</strong>, then <strong>+ Add → Add custom connector</strong>.</li>
        <li>Paste the URL and <strong>Continue</strong>. Sign-in method: <strong>OAuth</strong>. Then <strong>Add</strong>.</li>
        <li><strong>Connect</strong>. ${signIn}</li>
        <li>${ALWAYS_ALLOW}</li>
        <li>Pick <strong>Cowork</strong> in the message box. The connector is there; it syncs at the start of each session.</li>
      </ol>`,
    more: `<p>Team and Enterprise: an Owner adds it under <strong>Organization settings → Connectors</strong>; members <strong>Connect</strong> it. Your colleagues can also join your company here by themselves, without signing in: <a href="/docs#claude-team">how</a>.</p>
      <p class="note">On Team and Enterprise, Cowork asks before each change until an Owner turns on <strong>Allow "Always allow" for connector tools</strong> (Organization settings → Cowork → Permissions). <a href="/help#admin">A text for your admin</a>.</p>`,
    works: [
      ["Plans", "Cowork is on paid plans: Pro, Max, Ultra, Team and Enterprise", "part"],
      ["Tools", "Every tool; the connector you added at claude.ai, loaded at session start", "yes"],
      ["Views (MCP Apps)", "Interactive connectors work in Cowork; an organization's Owner can turn some off", "yes"],
      ["Approvals", "Team and Enterprise: changes ask first until an Owner allows Always allow", "part"]
    ],
    uses: [
      { id: "inbox", prompt: "Go through the inbox and draft replies to every customer waiting." },
      { id: "social", prompt: "Draft this week's posts for LinkedIn and Instagram from our new menu." },
      { id: "analytics", prompt: "Compare this week's visitors and sales with last week." },
      { id: "download", prompt: "Take the price list in my files and sell it as a PDF for €5." },
      { id: "newsletter", prompt: "Write the monthly newsletter about the new menu and send me a test." }
    ],
    usesSub: "Cowork takes longer tasks; hand it a week's worth of company work and approve what it drafts.",
    faq: [
      ["Do I add it twice, for chat and Cowork?", "No. A custom connector added at claude.ai is loaded in Cowork, synced at the start of each session."],
      ["Which plans have Cowork?", "The paid plans: Pro, Max, Ultra, Team and Enterprise."],
      ["Why does Cowork ask before each change?", "On Team and Enterprise an Owner has to allow \"Always allow\" first: Organization settings → Cowork → Permissions. <a href=\"/help#admin\">A text for your admin</a>."],
      ["Is the Code tab the same as Cowork?", 'No. The desktop app\'s Code tab is Claude Code: <a href="/claude-code">Claude Code guide</a>.']
    ]
  },
  // --------------------------------------------------------------- Copilot
  {
    path: "/copilot",
    ref: "copilot",
    phone: false,
    name: "GitHub Copilot",
    maker: "GitHub",
    logo: { si: "githubcopilot" },
    colors: ["#c9a2ff", "#6e40c9", "#170c35"],
    ui: UI.copilot,
    title: "OpenPolsia for GitHub Copilot: CLI and VS Code agent",
    description: "Add OpenPolsia to GitHub Copilot: Copilot CLI and the VS Code agent share ~/.copilot/mcp-config.json. Hosting, domain, email and Stripe.",
    h1: "Ship from GitHub Copilot to a live company",
    bullets: ["Copilot CLI: one command", "VS Code's agent and the Copilot app read the same setup", "Hosting, domain, email and Stripe"],
    hint: "Free to start. Copilot Business and Enterprise: an admin enables MCP servers first.",
    hero: { ask: "Deploy this repo as my company's website and test it.", slug: "shiplog", domain: "shiplog.dev" },
    line: "Copilot CLI and VS Code's agent, from ~/.copilot/mcp-config.json. Not the cloud agent.",
    connects: "copilot mcp add, or mcp-config.json",
    auth: "OAuth (browser)",
    apps: "part",
    connect: { text: "Run this; it writes <code>~/.copilot/mcp-config.json</code>, which VS Code's agent reads too.", label: "Terminal", box: `copilot mcp add --transport http OpenPolsia "${urlFor("copilot")}"` },
    ask: { prompt: "Deploy this repo as my company's website and test it.", reply: "Preview deployed and tested: / and /changelog load, no errors in the logs. Promote it to shiplog.dev?", tools: ["deployApp", "testApp", "appLogs"] },
    steps: `<ol>
        <li>Run the command from step 1. Or in Copilot CLI: <code>/mcp add</code>, choose <strong>HTTP</strong>, paste the URL, Tools <code>*</code>, then <strong>Ctrl+S</strong>.</li>
        <li>A browser opens to sign in. ${signIn}</li>
        <li>Later, if it shows <strong>needs-auth</strong>: <code>/mcp auth OpenPolsia</code>.</li>
      </ol>`,
    more: `<p>The file itself (VS Code's Copilot agent and the GitHub Copilot desktop app use it too):</p>
      ${copyBox("~/.copilot/mcp-config.json", "{\n  \"mcpServers\": {\n    \"OpenPolsia\": {\n      \"type\": \"http\",\n      \"url\": \"" + urlFor("copilot") + "\",\n      \"tools\": [\"*\"]\n    }\n  }\n}")}
      <p class="note">Copilot Business and Enterprise: an admin turns on <strong>MCP servers in Copilot</strong> (Settings → Copilot → Policies). Copilot's cloud agent on github.com can't use OpenPolsia: it doesn't sign in to remote servers with OAuth.</p>`,
    works: [
      ["Copilot CLI", "Every tool; sign-in in the browser", "yes"],
      ["VS Code agent", 'Reads ~/.copilot/mcp-config.json; views are experimental (<a href="/vscode">VS Code guide</a>)', "part"],
      ["Cloud agent", "Not supported: it takes only remote servers with a key, no OAuth", "no"],
      ["Business, Enterprise", "An admin enables MCP servers in Copilot first", "part"]
    ],
    uses: [
      { id: "landing", prompt: "Deploy this repo as my company's website and test it." },
      { id: "repo", prompt: "Mirror this repo's main branch into the company's repo." },
      { id: "signup", prompt: "Add a waitlist with a database; show me the sign-ups after a test." },
      { id: "checkout", prompt: "Add a Stripe checkout for the yearly plan, test mode." }
    ],
    usesSub: "Copilot already knows your repo; OpenPolsia gives it the hosting, money and inbox.",
    faq: [
      ["Does Copilot's cloud agent work?", "No. The cloud agent on github.com only takes remote MCP servers with a key in a header, and OpenPolsia signs in with OAuth. Use Copilot CLI or VS Code."],
      ["Do VS Code and the CLI share the setup?", "Yes. VS Code's Copilot agent reads <code>~/.copilot/mcp-config.json</code>, the file <code>copilot mcp add</code> writes."],
      ["My organization blocks it", "On Copilot Business and Enterprise the policy <strong>MCP servers in Copilot</strong> is off by default; an admin turns it on. A registry-only setting can block it too."]
    ]
  },
  // ------------------------------------------------------ Windsurf / Devin
  {
    path: "/windsurf",
    ref: "windsurf",
    phone: false,
    name: "Windsurf",
    maker: "Cognition",
    logo: { si: "windsurf", hex: "#0B100F" },
    colors: ["#62ecd2", "#0f766e", "#03241f"],
    ui: UI.windsurf,
    title: "OpenPolsia for Windsurf (Devin Desktop): MCP setup",
    description: "Add OpenPolsia to Windsurf, now Devin Desktop: one entry in mcp_config.json, signed in with OAuth. Hosting, domain, email and Stripe for your project.",
    h1: "Put your Windsurf project live as a company",
    bullets: ["Windsurf is now Devin Desktop: one config entry", "Devin Local signs in with OAuth", "Hosting, domain, email and Stripe"],
    hint: "Free to start. Teams and Enterprise: an admin allows MCP first.",
    hero: { ask: "Deploy this project as my company's website and test it.", slug: "wavecal", domain: "wavecal.app" },
    line: "Windsurf, now Devin Desktop: one entry in mcp_config.json; Devin Local signs in.",
    connects: "mcp_config.json, or devin mcp add",
    auth: "OAuth (browser)",
    apps: "no",
    connect: { text: "Add this to <code>~/.config/devin/mcp_config.json</code> (Windows: <code>%APPDATA%\\devin\\mcp_config.json</code>).", label: "mcp_config.json", box: `{\n  "mcpServers": {\n    "OpenPolsia": {\n      "url": "${urlFor("windsurf")}",\n      "transport": "http"\n    }\n  }\n}` },
    ask: { prompt: "Deploy this project as my company's website and test it.", reply: "Preview is live at wavecal.openpolsia.app and passed <code>testApp</code>. Say yes and I promote it.", tools: ["uploadLink", "deployApp", "testApp"] },
    steps: `<ol>
        <li>Add the entry from step 1 to <code>~/.config/devin/mcp_config.json</code>, or <code>.devin/mcp_config.json</code> for one project.</li>
        <li>Start a chat with <strong>Devin Local</strong>. You're asked to sign in when the server is first used. ${signIn}</li>
        <li>Shows <strong>Needs authentication</strong> later? Click <strong>Authenticate</strong> (or <strong>Re-authenticate</strong>) under Customize → MCPs.</li>
      </ol>`,
    more: `<p>With the Devin CLI (<code>-s user</code>: for every folder, not only this one):</p>
      ${copyBox("Terminal", "devin mcp add -s user OpenPolsia \"" + urlFor("windsurf") + "\"\ndevin mcp login OpenPolsia")}
      <p class="note">Windsurf was renamed Devin Desktop on 2 June 2026; Cascade is its legacy agent. Teams and Enterprise: an admin turns on <strong>Allow MCP</strong> (Team settings → MCP &amp; ACP); an allowlist blocks servers not on it.</p>`,
    works: [
      ["Tools", "Every tool, in Devin Local", "yes"],
      ["Approvals", "Devin asks before each MCP tool call by default", "yes"],
      ["Views (MCP Apps)", "Not in Devin Desktop: the overview and approvals come as text", "no"],
      ["Teams, Enterprise", "An admin allows MCP; an allowlist must include OpenPolsia", "part"]
    ],
    uses: [
      { id: "landing", prompt: "Deploy this project as my company's website and test it." },
      { id: "domain", prompt: "Point wavecal.app at the site." },
      { id: "checkout", prompt: "Sell the Pro version for €8 a month with Stripe, test mode." },
      { id: "mail", prompt: "Set up support@wavecal.app." },
      { id: "repo", prompt: "Commit this version to the company repo before the release." }
    ],
    usesSub: "Devin Local edits your project; OpenPolsia hosts it and runs the company around it.",
    faq: [
      ["Windsurf or Devin Desktop?", "Windsurf was renamed Devin Desktop on 2 June 2026. Settings carried over; the agent for new chats is Devin Local."],
      ["Where is the config file?", "<code>~/.config/devin/mcp_config.json</code> (Windows: <code>%APPDATA%\\devin\\mcp_config.json</code>), or <code>.devin/mcp_config.json</code> in a project."],
      ["Does Cascade work?", "Cascade is the legacy agent and starts no new conversations. Use Devin Local."]
    ]
  },
  // ------------------------------------------------------------------ Cline
  {
    path: "/cline",
    ref: "cline",
    phone: false,
    name: "Cline",
    maker: "Cline Bot Inc.",
    logo: { si: "cline" },
    colors: ["#c9b8ff", "#5b4bb7", "#140f33"],
    ui: UI.cline,
    title: "Cline MCP: how to add a remote MCP server | OpenPolsia",
    description: "Add a remote MCP server to Cline: Customize, MCP, Add Remote Server, or cline mcp add in the terminal. Step by step, with OpenPolsia as the example.",
    h1: "Add OpenPolsia to Cline as a remote MCP server",
    bullets: ["A short form, or one command", "VS Code, the CLI and the desktop app share it", "Hosting, your own domain, email and Stripe"],
    hint: "Free to start. New to Cline? Its accounts are closed, so you need your own model provider or a local model.",
    hero: { ask: "Deploy this app as my company's website and test it.", slug: "notecraft", domain: "notecraft.io" },
    line: "Customize → MCP → Add Remote Server, or cline mcp add.",
    connects: "Add Remote Server, or cline mcp add",
    auth: "OAuth sign-in",
    apps: "no",
    connect: { text: "In Cline: <strong>Customize</strong> (the wrench) → <strong>MCP</strong> → <strong>Add Remote Server</strong>, and paste this URL.", label: "Server URL", box: urlFor("cline") },
    ask: { prompt: "Deploy this app as my company's website and test it.", reply: "Deployed a preview and ran the tests; one route returned 404, fixed it. All green now. Promote?", tools: ["deployApp", "testApp", "appLogs"] },
    steps: `<ol>
        <li>In VS Code: click <strong>Customize</strong>, the wrench at the top of the Cline panel, then <strong>MCP</strong> → <strong>Add Remote Server</strong>. In versions before 4.0: the <strong>MCP Servers</strong> icon, then <strong>Remote Servers</strong>.</li>
        <li>Server Name: OpenPolsia. Server URL: the one in step 1. Leave Transport Type on <strong>Streamable HTTP</strong>. <strong>Add Server</strong>.</li>
        <li>OpenPolsia is now in the list, with an <strong>Authenticate</strong> button. Click it. ${signIn}</li>
      </ol>`,
    more: `<p><strong>In the terminal</strong>, with the Cline CLI:</p>
      ${copyBox("Terminal", "cline mcp add OpenPolsia \"" + urlFor("cline") + "\" --transport http --yes")}
      <p>Then run <code>cline mcp</code>, choose <strong>Authorize OAuth</strong> and pick OpenPolsia: your browser opens.</p>
      <p><strong>In Cline Desktop</strong>: <strong>Customize → MCP → Add MCP Server</strong>, type <strong>Remote</strong>, the same URL. Then <strong>Connect</strong> to sign in.</p>
      <p><strong>Or in the file</strong> that all three share:</p>
      ${copyBox("~/.cline/data/settings/cline_mcp_settings.json", "{\n  \"mcpServers\": {\n    \"OpenPolsia\": {\n      \"type\": \"streamableHttp\",\n      \"url\": \"" + urlFor("cline") + "\"\n    }\n  }\n}")}
      <p class="note">Keep the <code>"type"</code> line: without it, Cline uses the old SSE transport and can't connect.</p>`,
    works: [
      ["Tools", "Every tool, in the VS Code extension, the CLI and the desktop app", "yes"],
      ["Sign-in", "OAuth: Authenticate in VS Code, cline mcp → Authorize OAuth in the CLI, Connect in the desktop app", "yes"],
      ["Your model", "Your own model provider or a local model. Cline credits and ClinePass you already have work until 15 January 2027; new Cline accounts are closed", "part"],
      ["Views (MCP Apps)", "Not in Cline: the overview and approvals come as text", "no"],
      ["Enterprise", "An admin can block remote servers that people add themselves; then the admin has to add OpenPolsia for everyone", "part"]
    ],
    uses: [
      { id: "landing", prompt: "Deploy this app as my company's website and test it." },
      { id: "signup", prompt: "Add a sign-up form backed by a database; test one sign-up." },
      { id: "download", prompt: "Sell the template pack in my files for €15." },
      { id: "analytics", prompt: "Where did yesterday's visitors come from?" }
    ],
    usesSub: "Cline plans and edits; OpenPolsia is the hosting, payments and inbox it ships to.",
    faq: [
      ["How do I add any other MCP server to Cline?", 'A remote server: the same form with its URL, or <code>cline mcp add docs "https://example.com/mcp" --transport http --yes</code>. Does it want a key? Add <code>--header "Authorization: Bearer YOUR_KEY"</code>. A local server: the command that starts it, after two dashes, such as <code>cline mcp add files --yes -- npx -y @modelcontextprotocol/server-filesystem .</code>. Cline saves keys in its settings file, so keep that file private. All options: <a href="https://docs.cline.bot/mcp/mcp-overview" target="_blank" rel="noopener">Cline\'s own guide</a>.'],
      ["Where does Cline keep its MCP servers?", "In <code>~/.cline/data/<wbr>settings/<wbr>cline_mcp_settings.json</code>. The VS Code extension, the CLI and Cline Desktop read the same file, so you add a server once. To open it from the extension: <strong>Customize → MCP → Edit Configuration</strong>."],
      ["The server won't connect. What now?", "Look at the transport first: a server on Streamable HTTP needs <code>\"type\": \"streamableHttp\"</code>. Not signed in? <strong>Authenticate</strong> in the extension, or <code>cline mcp</code> → <strong>Authorize OAuth</strong>. Any other error: read it in the server's row in the extension and click <strong>Retry Connection</strong>. Does it connect, but do its tools time out? Open the row and set <strong>Request Timeout</strong> higher."],
      ["How do I remove a server, or turn it off?", "In the extension, the switch in its row turns it off. To remove it, open the row and click <strong>Delete Server</strong>. In the terminal: <code>cline mcp remove</code> and its name, or <code>cline mcp</code> → <strong>Enable/disable server</strong>."],
      ["Is Cline shutting down?", 'Cline is joining Replit. New Cline accounts are closed, and Cline credits and ClinePass stop on 15 January 2027. The extension, the CLI and the desktop app are open source and go on working with your own model provider, and your MCP servers stay. Source: <a href="https://docs.cline.bot/joining-replit" target="_blank" rel="noopener">Cline\'s announcement</a>. Want to move to something else? Your company stays the same in <a href="/agents">every AI that OpenPolsia works with</a>.'],
      ["Can my company's admin block it?", "Yes. In Cline Enterprise, an admin can block remote servers that people add themselves (<code>blockPersonalRemoteMCPServers</code>). Then ask the admin to add OpenPolsia for everyone (<code>remoteMCPServers</code>)."]
    ]
  },
  // -------------------------------------------------------------------- Zed
  {
    path: "/zed",
    ref: "zed",
    phone: false,
    name: "Zed",
    maker: "Zed Industries",
    logo: { si: "zedindustries", hex: "#1348DC" },
    colors: ["#7ea4ff", "#1348dc", "#06164a"],
    ui: UI.zed,
    title: "OpenPolsia for Zed: remote MCP server in the agent",
    description: "Add OpenPolsia to Zed's agent as a remote MCP server: Settings → AI → MCP Servers, OAuth sign-in. Hosting, domain, email and Stripe for your project.",
    h1: "Run your company from Zed's agent",
    bullets: ["A remote server: Settings → AI → MCP Servers", "Zed asks you to sign in with OAuth", "Hosting, domain, email and Stripe"],
    hint: "Free to start. Zed supports MCP tools and prompts.",
    hero: { ask: "Deploy this project as my company's website and test it.", slug: "fastnote", domain: "fastnote.dev" },
    line: "Settings → AI → MCP Servers → Add Remote Server; Zed asks you to sign in.",
    connects: "Add Remote Server, or settings.json",
    auth: "OAuth (prompt)",
    apps: "no",
    connect: { text: "Add it to <code>settings.json</code>, or <strong>Settings → AI → MCP Servers → Add Server → Add Remote Server</strong>.", label: "settings.json", box: `{\n  "context_servers": {\n    "OpenPolsia": {\n      "url": "${urlFor("zed")}"\n    }\n  }\n}` },
    ask: { prompt: "Deploy this project as my company's website and test it.", reply: "Deployed and tested the preview; it loads fast on a phone. Put it live on fastnote.dev?", tools: ["deployApp", "testApp", "screenshotPage"] },
    steps: `<ol>
        <li><strong>Settings → AI → MCP Servers</strong> (or the <code>agent: open settings</code> action).</li>
        <li><strong>Add Server → Add Remote Server</strong>, and paste the URL.</li>
        <li>Zed asks you to sign in with OAuth. ${signIn} A green dot says <strong>Server is active</strong>.</li>
      </ol>`,
    more: `<p>Zed starts the sign-in on its own when the server has no Authorization header set: leave <code>headers</code> out.</p>
      <p class="note">Zed supports MCP's tools and prompts; views (MCP Apps) aren't there yet, so the overview and approvals come as text.</p>`,
    works: [
      ["Tools", "Every tool, in Zed's agent", "yes"],
      ["Sign-in", "Zed's own OAuth prompt", "yes"],
      ["Views (MCP Apps)", "Not in Zed: the overview and approvals come as text", "no"]
    ],
    uses: [
      { id: "landing", prompt: "Deploy this project as my company's website and test it." },
      { id: "domain", prompt: "Connect fastnote.dev and check the SSL." },
      { id: "mail", prompt: "Set up hello@fastnote.dev for the company." },
      { id: "repo", prompt: "Commit the site to the company repo with a short message." }
    ],
    usesSub: "Zed's agent is fast at code; OpenPolsia makes the result a business.",
    faq: [
      ["Where do I add it?", "<strong>Settings → AI → MCP Servers → Add Server → Add Remote Server</strong>, or <code>context_servers</code> in settings.json."],
      ["How does sign-in start?", "When a remote server has no Authorization header, Zed asks you to sign in with OAuth."],
      ["Are the views there?", "No. Zed supports MCP tools and prompts; the overview and approvals come as text."]
    ]
  },
  // ------------------------------------------------------------------ goose
  {
    path: "/goose",
    ref: "goose",
    phone: false,
    name: "goose",
    maker: "Agentic AI Foundation",
    logo: { si: "goose" },
    colors: ["#f5c97f", "#8a5a1f", "#221508"],
    ui: UI.goose,
    title: "OpenPolsia for goose: add the company extension",
    description: "Add OpenPolsia to goose as a remote extension (Streamable HTTP) in one click or one command: hosting, domain, email, Stripe, with MCP Apps in goose Desktop.",
    h1: "Give goose a company to run",
    bullets: ["One click in goose Desktop, or goose configure", "Signs itself up with OAuth", "Views in goose Desktop (experimental)"],
    add: { label: "Add to goose", href: `goose://extension?url=${encUrl("goose")}&amp;type=streamable_http&amp;id=openpolsia&amp;name=OpenPolsia&amp;description=${encodeURIComponent("Your company: website, email, domain, Stripe")}` },
    hint: "Free to start. The link opens goose Desktop to add the extension.",
    hero: { ask: "Start a company for my idea: weekend climbing trips. Put a landing page live.", slug: "cragtrips", domain: "cragtrips.com" },
    line: "A remote extension: one click in goose Desktop, or goose configure.",
    connects: "Deeplink, goose configure or config.yaml",
    auth: "OAuth (automatic)",
    apps: "part",
    connect: { text: "Click <strong>Add to goose</strong>, or in the CLI: <code>goose configure</code> → <strong>Add Extension</strong> → <strong>Remote Extension (Streamable HTTP)</strong>.", label: "Extension URL", box: urlFor("goose") },
    ask: { prompt: "Start a company for my idea: weekend climbing trips. Put a landing page live.", reply: "Created <b>Crag Trips</b> and deployed the landing page to a preview; tests pass. Want it live?", tools: ["createCompany", "deployApp", "testApp"] },
    steps: `<ol>
        <li>goose Desktop: <strong>Add to goose</strong> above, or sidebar → <strong>Extensions → Add custom extension</strong>.</li>
        <li>goose CLI: <code>goose configure</code> → <strong>Add Extension</strong> → <strong>Remote Extension (Streamable HTTP)</strong>, and paste the URL.</li>
        <li>goose gets its client ID on its own (no keys); sign in when the browser opens. ${signIn}</li>
        <li>Start a new chat: the one that is open doesn't have it yet.</li>
      </ol>`,
    more: `<p>Or in <code>~/.config/goose/config.yaml</code>:</p>
      ${copyBox("config.yaml", "extensions:\n  openpolsia:\n    name: OpenPolsia\n    type: streamable_http\n    uri: " + urlFor("goose") + "\n    enabled: true\n    timeout: 300")}
      <p class="note">One session only: <code>goose session --with-streamable-http-extension "${urlFor("goose")}"</code>.</p>`,
    works: [
      ["Tools", "Every tool, in goose Desktop and the CLI", "yes"],
      ["Sign-in", "OAuth; goose registers itself, no keys", "yes"],
      ["Views (MCP Apps)", "In goose Desktop, experimental: some views render in the chat", "part"]
    ],
    uses: [
      { id: "landing", prompt: "Start a company for my idea: weekend climbing trips. Put a landing page live." },
      { id: "booking", prompt: "Let people book a spot on a trip and pay a deposit." },
      { id: "social", prompt: "Draft an Instagram-style post for LinkedIn and Bluesky about the first trip." },
      { id: "inbox", prompt: "Reply to everyone who asked about dates." }
    ],
    usesSub: "goose runs long tasks on its own; approvals keep money and posts in your hands.",
    faq: [
      ["Desktop or CLI?", "Both. The deeplink adds it in goose Desktop; <code>goose configure</code> adds it in the CLI."],
      ["Do I need a client ID?", "No. goose gets one on its own (Client ID Metadata Documents or dynamic registration)."],
      ["Do views work?", "In goose Desktop, MCP Apps are experimental: some views render in the conversation."]
    ]
  },
  // -------------------------------------------------------------- LM Studio
  {
    path: "/lm-studio",
    ref: "lm-studio",
    phone: false,
    name: "LM Studio",
    maker: "Element Labs",
    logo: { si: "lmstudio" },
    colors: ["#b6a2ff", "#4c3fb0", "#110d30"],
    ui: UI.lmstudio,
    title: "OpenPolsia for LM Studio: remote MCP with a local model",
    description: "Add OpenPolsia to LM Studio's mcp.json: a local model starts and runs your company, with hosting, domain, email and Stripe. OAuth in the browser.",
    h1: "Run a company with a local model in LM Studio",
    bullets: ["One click, or one entry in mcp.json", "Sign in through the browser, no keys", "Hosting, domain, email and Stripe"],
    add: { label: "Add to LM Studio", href: `https://lmstudio.ai/install-mcp?name=OpenPolsia&amp;config=${configFor("lm-studio")}` },
    hint: "Free to start. Remote servers need LM Studio 0.3.17 or later.",
    hero: { ask: "Start a company for my idea: an offline-first recipe app. Put a landing page live.", slug: "panfry", domain: "panfry.app" },
    line: "One click, or one entry in mcp.json (Program tab); a local model drives it.",
    connects: "One click, or mcp.json",
    auth: "OAuth (browser)",
    apps: "no",
    connect: { text: "Click <strong>Add to LM Studio</strong>. Or: <strong>Program</strong> tab (right sidebar) → <strong>Install → Edit mcp.json</strong>, add this, save.", label: "mcp.json", box: `{\n  "mcpServers": {\n    "OpenPolsia": {\n      "url": "${urlFor("lm-studio")}"\n    }\n  }\n}` },
    ask: { prompt: "Start a company for my idea: an offline-first recipe app. Put a landing page live.", reply: "Created <b>Panfry</b> and a landing page on a preview. Want me to put it live?", tools: ["createCompany", "deployApp", "testApp"] },
    steps: `<ol>
        <li>Click <strong>Add to LM Studio</strong>: its page opens the app.</li>
        <li>Or by hand: the <strong>Program</strong> tab in the right sidebar, <strong>Install → Edit mcp.json</strong>, add the entry from step 1 and save. Servers in it already? Add only what is inside <code>"mcpServers": { }</code>.</li>
        <li>A browser window opens to sign in. ${signIn}</li>
      </ol>`,
    more: `<p>Pick a model that is good at tool calls: OpenPolsia's tools do the work, the model decides which to call.</p>
      <p class="note">Remote MCP servers came in LM Studio 0.3.17. The <code>auth</code> block is only for services without dynamic registration; OpenPolsia doesn't need it.</p>`,
    works: [
      ["Tools", "Every tool, with a model that calls tools", "yes"],
      ["Sign-in", "OAuth in the browser, no client ID needed", "yes"],
      ["Views (MCP Apps)", "Not in LM Studio: the overview and approvals come as text", "no"]
    ],
    uses: [
      { id: "landing", prompt: "Start a company for my idea: an offline-first recipe app. Put a landing page live." },
      { id: "analytics", prompt: "How many visitors and sign-ups this week?" },
      { id: "inbox", prompt: "List the emails waiting for a reply." },
      { id: "social", prompt: "Draft a Mastodon post about the launch for me to approve." }
    ],
    usesSub: "Your model runs on your machine; the company runs on OpenPolsia.",
    faq: [
      ["Does my data leave my computer?", "Your prompts stay with your local model. What you ask OpenPolsia to do (a deploy, an email) goes to OpenPolsia, like any connector."],
      ["Which model?", "Any model in LM Studio that supports tool calls. Larger models pick the right tools more reliably."],
      ["Do I need to fill in auth?", "No. LM Studio signs up on its own; the <code>auth</code> block is for services without dynamic registration."]
    ]
  },
  // ---------------------------------------------------------------- Raycast
  {
    path: "/raycast",
    ref: "raycast",
    phone: "iphone",
    name: "Raycast",
    maker: "Raycast",
    logo: { si: "raycast" },
    colors: ["#ff9c8c", "#d23b3b", "#360909"],
    ui: UI.raycast,
    title: "OpenPolsia for Raycast: your company in Raycast AI",
    description: "Add OpenPolsia to Raycast AI as an HTTP MCP server with OAuth: run your website, email, domain and Stripe from Raycast on Mac, Windows and iPhone.",
    h1: "Run your company from Raycast",
    bullets: ["Install MCP Server: HTTP, OAuth Dynamic", "Mac, Windows and iOS", "Website, email, domain, Stripe and posts"],
    hint: "Free to start. MCP in Raycast AI is on Raycast Pro.",
    hero: { ask: "What's waiting for me today? Answer the customer emails.", slug: "brightdesk", domain: "brightdesk.co" },
    line: "Install MCP Server: HTTP with OAuth Dynamic. Mac, Windows and iOS; Raycast Pro.",
    connects: "Install MCP Server command",
    auth: "OAuth (Dynamic)",
    apps: "no",
    connect: { text: "Open <strong>Install MCP Server</strong>. Transport <strong>HTTP</strong>, this URL, OAuth Type <strong>Dynamic</strong>, then <strong>Install MCP Server</strong> (⌘↵, on Windows Ctrl+Enter).", phone: "In the Raycast app: your avatar → <strong>AI → MCP Servers → +</strong>. Name it, paste this URL, OAuth Type <strong>Dynamic</strong>, <strong>Save</strong>, and sign in. MCP takes Raycast Pro.", label: "Server URL", box: urlFor("raycast") },
    ask: { prompt: "What's waiting for me today? Answer the customer emails.", reply: "2 emails need a reply and 1 post waits for approval. I drafted both replies; they're in your approvals.", tools: ["listApprovals", "listMail", "draftReply"] },
    steps: `<ol>
        <li>Search Raycast for <strong>Install MCP Server</strong> (or <strong>Manage MCP Servers → Install New Server</strong>).</li>
        <li>Name: OpenPolsia. Transport: <strong>HTTP</strong>. URL: the one in step 1. OAuth Type: <strong>Dynamic</strong>.</li>
        <li><strong>Install MCP Server</strong> (⌘↵, on Windows Ctrl+Enter), then <strong>Sign In</strong> when Raycast asks. ${signIn}</li>
      </ol>`,
    more: `<p><strong>On iPhone</strong>: Account avatar → <strong>AI → MCP Servers → +</strong>. Name, URL, OAuth Type, <strong>Save</strong>.</p>
      <p class="note">Raycast asks you to sign in before any of the tools show. Sign out with the <strong>Logout Server</strong> action. Enterprise organizations can limit members to the servers they push.</p>`,
    works: [
      ["Plans", "MCP in Raycast AI is a Raycast Pro feature", "part"],
      ["Tools", "Every tool, in Raycast AI on Mac, Windows and iOS", "yes"],
      ["Views (MCP Apps)", "Not documented for Raycast: the overview and approvals come as text", "no"]
    ],
    uses: [
      { id: "inbox", prompt: "What's waiting for me today? Answer the customer emails." },
      { id: "analytics", prompt: "Visitors and sales today, in one line." },
      { id: "social", prompt: "Draft a post about today's update for LinkedIn and X." },
      { id: "checkout", prompt: "Make a €49 payment link for the workshop." },
      { id: "newsletter", prompt: "Draft a newsletter announcing the workshop date." }
    ],
    usesSub: "Raycast is one keystroke away: quick checks and small jobs on your company, all day.",
    faq: [
      ["Which OAuth type?", "<strong>Dynamic</strong>. Raycast registers itself (dynamic client registration with PKCE); no client ID needed."],
      ["Do I need Raycast Pro?", "Raycast's MCP manual marks it as a Pro feature."],
      ["Does it work on my iPhone?", "Yes: Account avatar → AI → MCP Servers → +."]
    ]
  },
  // ------------------------------------------------------------- Perplexity
  // perplexity.ai/help-center/en/articles, read 29 Dec 2026: 13915507 (custom
  // remote connectors: the form, sign-in, admins, the CLI), 11502712 (local
  // and remote; the Mac app), 2026091802 (troubleshooting; the plans)
  {
    path: "/perplexity",
    ref: "perplexity",
    phone: false,
    name: "Perplexity",
    maker: "Perplexity AI",
    logo: { si: "perplexity" },
    colors: ["#7ae8f3", "#128494", "#04252a"],
    ui: UI.perplexity,
    title: "Perplexity: add a custom remote MCP connector | OpenPolsia",
    description: "Add a custom remote MCP connector in Perplexity, step by step: web, Mac or terminal, and what to do when it won't connect. Example: OpenPolsia.",
    h1: "Add OpenPolsia to Perplexity as a custom remote MCP connector",
    bullets: ["A custom remote connector, signed in with OAuth", "Research, then launch from the same chat", "Website, email, domain and Stripe"],
    hint: "Free to start. Custom connectors are on Perplexity's Pro, Max and Enterprise plans.",
    hero: { ask: "Research meal-prep services in Berlin, then put a landing page live for mine.", slug: "prepbox", domain: "prepbox.de" },
    line: "Plugins → Add custom → Add MCP connector: Remote.",
    connects: "Plugins → Add custom",
    auth: "OAuth sign-in",
    apps: "no",
    connect: { text: 'On <a href="https://www.perplexity.ai/computer/plugins" target="_blank" rel="noopener">perplexity.ai/computer/plugins</a>: <strong>Add custom → Add MCP connector</strong>, <strong>Remote</strong>.', label: "MCP server URL", box: urlFor("perplexity") },
    ask: { prompt: "Research meal-prep services in Berlin, then put a landing page live for mine.", reply: "Summed up the competitors and their prices. Your page leads with what sets you apart. Preview is up; put it live?", tools: ["createCompany", "deployApp", "testApp"] },
    steps: `<ol>
        <li>Open <a href="https://www.perplexity.ai/computer/plugins" target="_blank" rel="noopener">perplexity.ai/computer/plugins</a>, then <strong>Add custom → Add MCP connector</strong>. Choose <strong>Remote</strong>.</li>
        <li>Name: OpenPolsia. MCP server URL: the one in step 1. Under <strong>Advanced</strong>, set Authentication to <strong>OAuth</strong>.</li>
        <li>Tick the notice, <strong>Add as plugin</strong>, then <strong>Connect</strong>. ${signIn}</li>
        <li>In a chat: <strong>+ → Use a plugin</strong>, or @-mention it.</li>
      </ol>`,
    more: `<p><strong>In the Mac app</strong>: <strong>Plugins → Add custom → Connector → Add MCP connector</strong>, the same name, URL and OAuth. Tick the notice, then <strong>Add</strong>. If it shows <strong>Connect</strong>, click it and sign in.</p>
      <p><strong>In the Perplexity CLI</strong> (commands from Perplexity's guide); the second line signs you in:</p>
      ${copyBox("Terminal", `perplexity computer connectors create OpenPolsia --url "${urlFor("perplexity")}"\nperplexity computer connectors connect OpenPolsia`)}
      <p>No client ID or secret: Perplexity registers itself. Connected once, it's connected for your account everywhere, also in Computer (type <strong>/</strong> and pick it).</p>
      <p class="note">Enterprise: an admin turns on "Allow members to add custom connectors" (off by default), or adds it under Organization settings → Connectors.</p>`,
    works: [
      ["Plans", "Custom connectors: Pro, Max or Enterprise", "part"],
      ["Tools", "Every tool, in chats and in Computer", "yes"],
      ["Views (MCP Apps)", "Not documented for Perplexity: the overview and approvals come as text", "no"]
    ],
    uses: [
      { id: "landing", prompt: "Research meal-prep services in Berlin, then put a landing page live for mine." },
      { id: "checkout", prompt: "Price a weekly box from what competitors charge and add a Stripe checkout." },
      { id: "social", prompt: "Find what people ask about meal prep and draft a LinkedIn post answering it." },
      { id: "analytics", prompt: "Compare my visitors this week with last week." }
    ],
    usesSub: "Perplexity finds the facts; OpenPolsia acts on them in your company.",
    faq: [
      ["How do I add any other custom remote MCP connector?", 'The same way: <strong>Plugins → Add custom → Add MCP connector → Remote</strong>, a name, and the server\'s own https:// URL. Under Advanced you choose how it signs in (OAuth, API key or none), and Streamable HTTP or SSE. The server\'s maker says which. Tick the notice, <strong>Add as plugin</strong>, then <strong>Connect</strong> if it asks. All fields: <a href="https://www.perplexity.ai/help-center/en/articles/13915507-adding-custom-remote-connectors" target="_blank" rel="noopener">Perplexity\'s own guide</a>.'],
      ["It won't connect. What now?", 'The sign-in needs pop-ups and third-party cookies: allow both for perplexity.ai, or try a private window without extensions. Then <strong>Plugins → Installed → Disconnect</strong>, and <strong>Connect</strong> again. More in <a href="https://www.perplexity.ai/help-center/en/articles/2026091802-troubleshooting-connectors" target="_blank" rel="noopener">Perplexity\'s troubleshooting guide</a>.'],
      ["It's connected, but Perplexity doesn't use it", "Pick it for that chat: <strong>+ → Use a plugin</strong>, or @-mention it. In Computer, type <strong>/</strong>. Are tools missing after an update? Disconnect it and connect it again."],
      ["Can I add a local MCP server?", 'Not in the Mac app: it doesn\'t support adding your own for now. Perplexity\'s <a href="https://www.perplexity.ai/help-center/en/articles/2026091802-troubleshooting-connectors" target="_blank" rel="noopener">Portable Computer does</a>. See <a href="https://www.perplexity.ai/help-center/en/articles/11502712-local-and-remote-mcps-for-perplexity" target="_blank" rel="noopener">Perplexity\'s guide to local and remote servers</a>. OpenPolsia is a remote one, so there is nothing to install.'],
      ["Where did Connectors go?", "Perplexity renamed them Plugins. Custom ones are under <strong>Plugins → Add custom</strong>."],
      ["Which plan do I need?", "Custom MCP connectors are on Pro, Max or Enterprise. In an organization, an admin allows members to add them."],
      ["Do I need a client ID?", "No. Perplexity uses dynamic client registration when the server supports it, and OpenPolsia does."]
    ]
  },
  // ------------------------------------------------------ Le Chat / Mistral
  {
    path: "/le-chat",
    ref: "le-chat",
    phone: false,
    name: "Le Chat",
    maker: "Mistral AI",
    logo: { si: "mistralai" },
    colors: ["#ffb56f", "#e0480c", "#421203"],
    ui: UI.lechat,
    title: "OpenPolsia for Le Chat (Mistral Vibe): custom MCP connector",
    description: "Add OpenPolsia to Le Chat, now Mistral Vibe, as a custom MCP connector with OAuth 2.1: your website, email, domain and Stripe, run from Mistral's assistant.",
    h1: "Run your company from Le Chat",
    bullets: ["Le Chat is now Mistral Vibe: one custom connector", "Add it on the web, or in the Vibe CLI", "Website, email, domain and Stripe"],
    hint: "Free to start. On Free, Pro and Student plans you are your own admin.",
    hero: { ask: "Start a company for my idea: French lessons over video. Put a landing page live.", slug: "parlons", domain: "parlons.fr" },
    line: "Now Mistral Vibe: Connectors → Add Connector → Custom MCP Connector.",
    connects: "Custom MCP Connector, or vibe mcp add",
    auth: "OAuth 2.1",
    apps: "no",
    connect: { text: "<strong>Connectors → + Add Connector → Custom MCP Connector</strong>. Name <code>OpenPolsia</code>, this URL, <strong>Connect</strong>.", label: "Server URL", box: urlFor("le-chat") },
    ask: { prompt: "Start a company for my idea: French lessons over video. Put a landing page live.", reply: "Created <b>Parlons</b> with a landing page in French and English. Tested on a preview; shall I add booking next?", tools: ["createCompany", "deployApp", "testApp"] },
    steps: `<ol>
        <li>Open the <strong>Connectors</strong> page and click <strong>+ Add Connector</strong>.</li>
        <li>Tab <strong>Custom MCP Connector</strong>. Connector name: <code>OpenPolsia</code> (no spaces). Server URL: the one in step 1.</li>
        <li><strong>Connect</strong>, then sign in. ${signIn}</li>
      </ol>`,
    more: `<p><strong>Vibe Code CLI</strong>: the browser opens to sign in; later <code>/mcp login OpenPolsia</code>.</p>
      ${copyBox("Terminal", "vibe mcp add OpenPolsia --url \"" + urlFor("le-chat") + "\"")}
      <p class="note">Le Chat became Mistral Vibe (Vibe Work, still at chat.mistral.ai, also in the phone apps; Mistral doesn't say whether a custom connector works there). Adding a connector takes an administrator; on Free, Pro and Student plans that's the account owner.</p>`,
    works: [
      ["Tools", "Every tool, in Vibe Work and the Vibe CLI", "yes"],
      ["Sign-in", "OAuth 2.1 with dynamic client registration, detected on its own", "yes"],
      ["Views (MCP Apps)", "Custom connectors don't take resources yet: the overview and approvals come as text", "no"]
    ],
    uses: [
      { id: "landing", prompt: "Start a company for my idea: French lessons over video. Put a landing page live." },
      { id: "booking", prompt: "Let students book and pay for a 45-minute lesson." },
      { id: "mail", prompt: "Set up bonjour@parlons.fr." },
      { id: "social", prompt: "Draft a Bluesky and LinkedIn post in French and English for me to approve." },
      { id: "newsletter", prompt: "Send students a newsletter with this week's free lesson." }
    ],
    usesSub: "Mistral's assistant in French, English or any language; your company follows along.",
    faq: [
      ["Le Chat or Vibe?", "Le Chat is now Mistral Vibe; the chat is Vibe Work, still at chat.mistral.ai."],
      ["Who can add a connector?", "An administrator. On Free, Pro and Student plans, the account owner is the administrator."],
      ["How is it signed in?", `Vibe detects OAuth 2.1 with dynamic client registration on its own; you sign in with ${SIGN_IN_WAYS}.`]
    ]
  },
  // ------------------------------------------------------------------- Kimi
  {
    path: "/kimi",
    ref: "kimi",
    phone: false,
    name: "Kimi Code",
    maker: "Moonshot AI",
    logo: { si: "kimi", hex: "#1f4fd8" },
    colors: ["#8db6ff", "#1f4fd8", "#061238"],
    ui: UI.kimi,
    title: "OpenPolsia for Kimi Code: MCP server setup",
    description: "Add OpenPolsia to Kimi Code (CLI and desktop) in mcp.json and sign in with OAuth: hosting, your own domain, email and Stripe for what Kimi builds.",
    h1: "Ship what Kimi Code builds, as a company",
    bullets: ["One entry in ~/.kimi-code/mcp.json", "CLI and desktop share it", "Hosting, domain, email and Stripe"],
    hint: "Free to start. Kimi Code runs on your Kimi membership's coding quota.",
    hero: { ask: "Put this folder live as my company's website.", slug: "moonpad", domain: "moonpad.io" },
    line: "Kimi Code CLI and desktop: ~/.kimi-code/mcp.json, then /mcp-config login.",
    connects: "~/.kimi-code/mcp.json",
    auth: "OAuth (/mcp-config login)",
    apps: "no",
    connect: { text: "Add this to <code>~/.kimi-code/mcp.json</code> (or <code>/mcp-config</code> in Kimi Code), then <code>/mcp-config login OpenPolsia</code>.", label: "~/.kimi-code/mcp.json", box: `{\n  "mcpServers": {\n    "OpenPolsia": {\n      "url": "${urlFor("kimi")}"\n    }\n  }\n}` },
    ask: { prompt: "Put this folder live as my company's website and give me the preview link.", reply: "Preview at moonpad.openpolsia.app, tested on / and /docs. Say yes to put it live.", tools: ["uploadLink", "deployApp", "testApp"] },
    steps: `<ol>
        <li>Add the entry from step 1 to <code>~/.kimi-code/mcp.json</code>, or <code>.kimi-code/mcp.json</code> for one project.</li>
        <li>Start a new session, then <code>/mcp-config login OpenPolsia</code>. The browser opens. ${signIn}</li>
      </ol>`,
    more: `<p>Kimi Code desktop uses the same configuration as the CLI; it opens the system browser to sign in.</p>
      <p class="note">Edits to mcp.json apply to new sessions. The old Kimi CLI is archived: use Kimi Code CLI.</p>`,
    works: [
      ["Tools", "Every tool, in Kimi Code CLI and desktop", "yes"],
      ["Plans", "Uses your Kimi membership's coding quota; the Go tier has none", "part"],
      ["Views (MCP Apps)", "Not documented for Kimi Code: the overview and approvals come as text", "no"]
    ],
    uses: [
      { id: "landing", prompt: "Put this folder live as my company's website and give me the preview link." },
      { id: "signup", prompt: "Add a waitlist that saves sign-ups to a database." },
      { id: "domain", prompt: "Put the site on moonpad.io." },
      { id: "repo", prompt: "Commit this to the company repo." }
    ],
    usesSub: "Kimi writes the code; OpenPolsia hosts it, sells it and answers its email.",
    faq: [
      ["Does kimi.com's chat work?", "We found no official docs for custom MCP servers in the kimi.com chat; this guide is for Kimi Code, CLI and desktop."],
      ["How do I sign in?", "<code>/mcp-config login OpenPolsia</code> opens the browser."],
      ["I changed mcp.json and nothing happened", "Changes apply to new sessions: start one."]
    ]
  },
  // ------------------------------------------- Pally (texting, checked 7 Dec 2026)
  // pally.com/changelog.md, 27 Oct 2026: "Connect a custom MCP server by its
  // address in chat". It signs in as a CIMD client (OAuth, PKCE, refresh).
  {
    path: "/pally",
    ref: "pally",
    phone: true,
    name: "Pally",
    maker: "Pally",
    logo: { si: "pally" },
    colors: ["#bcd2ff", "#2f6df6", "#0a1f52"],
    ui: UI.pally,
    title: "OpenPolsia for Pally: run your company by text",
    description: "Text Pally one line to connect OpenPolsia, then run your company from iMessage, WhatsApp or Telegram: website, email, payments and your own domain.",
    h1: "Run your company by text, with Pally",
    bullets: ["Text one line to connect", "iMessage, WhatsApp and Telegram", "Website, email, domain and Stripe"],
    hint: "Free to start, and so is Pally.",
    hero: { ask: "Start a company for my idea: sourdough bread delivery. Put a landing page live.", slug: "crumb", domain: "crumb.bakery" },
    line: "Text Pally the address; tap the sign-in link it sends.",
    connects: "A text to Pally with the address",
    auth: "OAuth sign-in (link by text)",
    apps: "no",
    connect: { text: "Text this to Pally:", label: "Message", box: `Connect the MCP server ${urlFor("pally")}` },
    ask: { prompt: "Start a company for my idea: sourdough bread delivery. Put a landing page live.", reply: "Done: Crumb has a landing page with an order form. Here's the preview. Put it live?", tools: ["createCompany", "deployApp", "testApp"] },
    steps: `<ol>
        <li>Open your chat with Pally. New to it? Start at <a href="https://pally.com" target="_blank" rel="noopener">pally.com</a>.</li>
        <li>Send the message from step 1, and say yes to its warning.</li>
        <li>Tap the sign-in link Pally sends. ${signIn}</li>
        <li>Text what you want, for example: <em>${FIRST_PROMPT}</em></li>
      </ol>`,
    more: `<p>Pally keeps API keys on a secure page, never in the chat.</p>
      <p class="note">Other ways to use it on your phone: <a href="/phone">your phone</a>.</p>`,
    works: [
      ["Tools", "Every tool, by text", "yes"],
      ["Views (MCP Apps)", "Not in a text thread: the overview and approvals come as text and links", "no"],
      ["Skills", "As the readSkill tool", "yes"]
    ],
    uses: [
      { id: "landing", prompt: "Start a company for my idea: sourdough bread delivery. Put a landing page live." },
      { id: "signup", prompt: "Add a form so people can pre-order for Saturday." },
      { id: "checkout", prompt: "Take payments for a €12 loaf box." },
      { id: "inbox", prompt: "Any customer email? Draft the replies and text them to me." }
    ],
    usesSub: "Text it like you'd text a friend who runs your company.",
    faq: [
      ["Do I need a computer?", "No. Connect, sign in and run it all from your phone."],
      ["Does it cost anything?", "No: OpenPolsia is free to start, and Pally says it is free too, without a card. When it is full, new people wait on a list."],
      ["How do I disconnect?", "Ask Pally to disconnect OpenPolsia, or revoke the connection on your OpenPolsia account page."]
    ]
  },
  // -------------------------------------- Instinct (texting, checked 13 Dec 2026)
  // Instinct documents no way to add an MCP server of your own, and other
  // makers report that there is none; Read AI's guide
  // (read.ai/resources/read-ai-to-instinct) has one under Connected apps.
  // Not tried. Invite-only. So the page says just that, and the start flow
  // leaves it out (unproven).
  {
    path: "/instinct",
    ref: "instinct",
    phone: false,
    unproven: true,
    name: "Instinct",
    maker: "Instinct",
    logo: { mono: ["In", "#d4572a"] },
    colors: ["#f6c3a8", "#d4572a", "#3d1407"],
    ui: UI.instinct,
    title: "OpenPolsia for Instinct: what we know so far",
    description: "Can Instinct run your company with OpenPolsia? Instinct doesn't document adding an MCP server of your own yet. What we know, and what to use until then.",
    h1: "Can you use Instinct with OpenPolsia?",
    bullets: ["Instinct documents no way to add it yet", "Poke and Pally do the same by text, today", "Website, email, domain and Stripe"],
    hint: "Free to start. Instinct is invite-only, and we haven't tried this ourselves.",
    hero: { ask: "Start a company for my idea: weekend surf lessons. Put a landing page live.", slug: "swellday", domain: "swellday.com" },
    line: "Not documented by Instinct yet.",
    connects: "Not documented yet",
    auth: "Not known",
    apps: "no",
    connect: { text: "Does your Instinct account let you add an MCP server? Then this is the URL.", label: "Server URL", box: urlFor("instinct") },
    ask: { prompt: "Start a company for my idea: weekend surf lessons. Put a landing page live.", reply: "Swellday is set up with a booking form; the preview passed its tests. Put it live?", tools: ["createCompany", "deployApp", "testApp"] },
    steps: `<p>We can't say yes yet. Instinct has no public steps for adding an MCP server of your own. One other company's guide puts it under <strong>Connected apps</strong>; others report that the option isn't there.</p>
      <p>To run your company by text today:</p>`,
    more: `<p class="note">The guide: <a href="https://www.read.ai/resources/read-ai-to-instinct">Read AI's, for Instinct</a>. Does it work for you? <a href="mailto:support@firmkit.ai">Tell us</a>. Other ways on your phone: <a href="/phone">your phone</a>.</p>`,
    works: [
      ["Adding it", "Not documented by Instinct, not tried by us", "no"]
    ],
    uses: [
      { id: "landing", prompt: "Start a company for my idea: weekend surf lessons. Put a landing page live." },
      { id: "booking", prompt: "Let people book a Saturday lesson." },
      { id: "checkout", prompt: "Take €45 per lesson when they book." },
      { id: "inbox", prompt: "Any questions from customers? Draft the replies." }
    ],
    usesSub: "Once it can be added. Until then, ask Poke or Pally.",
    faq: [
      ["Did you try it?", "No. Instinct is invite-only."],
      ["What can I text instead?", '<a href="/poke">Poke</a> and <a href="/pally">Pally</a>: both take OpenPolsia, on your phone.'],
      ["How do I disconnect?", "Revoke the connection on your OpenPolsia account page."]
    ]
  },
  // -------------------------------------------- Poke (texting, checked 7 Dec 2026)
  // poke.com/docs/mcp-servers: the prefilled form /integrations/new?name&url,
  // OAuth with dynamic client registration; tried 7 Dec 2026. The recipe:
  // Poke Kitchen, "Start a Business" (poke.com/r/JrxyMR-AX-t, in review).
  {
    path: "/poke",
    ref: "poke",
    phone: true,
    name: "Poke",
    maker: "The Interaction Company",
    logo: { si: "poke" },
    colors: ["#9be7b0", "#1f8f45", "#06240f"],
    ui: UI.poke,
    title: "OpenPolsia for Poke: run your company by text",
    description: "Add OpenPolsia to Poke in one tap, then run your company by iMessage, WhatsApp or Telegram: website, email, payments and your own domain.",
    h1: "Run your company by text, with Poke",
    bullets: ["One tap: Add to Poke", "iMessage, WhatsApp and Telegram", "Website, email, domain and Stripe"],
    add: { label: "Add to Poke", href: `https://poke.com/integrations/new?name=OpenPolsia&amp;url=${encUrl("poke")}` },
    hint: "Free to start. The link fills in Poke's form; you need a Poke account first.",
    hero: { ask: "Start a company for my idea: plant care visits. Put a landing page live.", slug: "leafy", domain: "leafy.house" },
    line: "Add to Poke (a prefilled form), or the Start a Business recipe.",
    connects: "One link: Add to Poke",
    auth: "OAuth sign-in",
    apps: "no",
    connect: { text: "Tap <strong>Add to Poke</strong> above, or paste the URL at <strong>poke.com/integrations/new</strong>.", label: "Server URL", box: urlFor("poke") },
    ask: { prompt: "Start a company for my idea: plant care visits. Put a landing page live.", reply: "Leafy is set up with a booking form. Preview tested; say yes and it goes live.", tools: ["createCompany", "deployApp", "testApp"] },
    steps: `<ol>
        <li>New to Poke? Make an account first: <a href="https://poke.com/get-started" target="_blank" rel="noopener">poke.com/get-started</a>.</li>
        <li>Tap <strong>Add to Poke</strong> (or fill in the URL at poke.com/integrations/new).</li>
        <li>Tap <strong>Create Integration</strong>. ${signIn}</li>
        <li>Text Poke what you want, for example: <em>${FIRST_PROMPT}</em></li>
      </ol>`,
    more: `<p><strong>The recipe</strong>: <a href="https://poke.com/r/JrxyMR-AX-t">Start a Business</a> adds OpenPolsia and walks you through your first company. Poke first warns that it hasn't verified the recipe.</p>
      <p><strong>From a terminal</strong>:</p>
      ${copyBox("Terminal", "npx poke@latest mcp add \"" + urlFor("poke") + "\" -n OpenPolsia")}
      <p class="note">Other ways to use it on your phone: <a href="/phone">your phone</a>.</p>`,
    works: [
      ["Tools", "Every tool, by text", "yes"],
      ["Views (MCP Apps)", "Not in a text thread: the overview and approvals come as text and links", "no"],
      ["Skills", "As the readSkill tool", "yes"]
    ],
    uses: [
      { id: "landing", prompt: "Start a company for my idea: plant care visits. Put a landing page live." },
      { id: "booking", prompt: "Let people book a visit on Saturdays." },
      { id: "checkout", prompt: "Take €25 per visit when they book." },
      { id: "social", prompt: "Write an Instagram post about the launch; I'll approve it." }
    ],
    usesSub: "Text it; it texts back when something needs you.",
    faq: [
      ["Do I need a computer?", "No. Add it, sign in and run it all from your phone."],
      ["What does it cost?", "OpenPolsia is free to start. Poke has a free plan, without a card."],
      ["What is the recipe?", "A ready-made setup in Poke: it adds OpenPolsia and starts with your idea."]
    ]
  }
];
