// /can-chatgpt-build-a-website: the ChatGPT side of
// /can-claude-build-a-website (claude-website.ts), and another answer:
// ChatGPT has its own site builder and host, ChatGPT Sites, so on a paid plan
// it does most of this without us. The page says that first.
//
// ChatGPT's side, read 20 Dec 2026, from OpenAI's own pages only:
//   help.openai.com/en/articles/20001339-creating-and-using-chatgpt-sites
//     (plans, own domain, selling through a payment processor, export, no
//     backup of data and files together),
//   learn.chatgpt.com/docs/sites/usage-and-cost (free hosting until 31 Jan
//     2027, then credits: allowance per plan, rates),
//   help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt
//     (custom MCP servers: Business, Enterprise and Edu, on the web).
// Read them again before changing a row, and after 1 February 2027 (hosting
// then costs credits). When ChatGPT's plugin directory has us, the plan rows
// change here and in clients.ts (/chatgpt). Our side: capabilities.ts,
// connect-pages.ts (CHATGPT_ACCESS), mcp-chatgpt.ts and the price markers.
//
// Written naming OpenPolsia (brandText renames it on firmkit.ai).
import { AI_WEBSITE_CSS } from "./claude-website";
import { appLd, faqBlock, faqLd, page } from "./site-kit";

const PATH = "/can-chatgpt-build-a-website";
/** The day OpenAI's pages were read, as the page says it */
export const CHATGPT_WEBSITE_CHECKED = "20 December 2026";

const SITES = "https://help.openai.com/en/articles/20001339-creating-and-using-chatgpt-sites";
const COST = "https://learn.chatgpt.com/docs/sites/usage-and-cost";
const CUSTOM_MCP = "https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt";
const out = (href: string, text: string) => `<a href="${href}" target="_blank" rel="noopener">${text}</a>`;

const GET_STARTED = `<a class="btn btn-ink" href="/start">Get started</a>`;

/** [what, ChatGPT Sites, ChatGPT and your own accounts, OpenPolsia] */
const ROWS: [string, string, string, string][] = [
  ["Which plan", "ChatGPT Plus, Pro, Business or Enterprise. Not Free or Go", "Any: ChatGPT writes the code, you put it online", "In ChatGPT: Business, Enterprise or Edu for now. On another plan, use it from Claude or Grok"],
  ["What you get", "A website or a small app with a database", "Anything your host can run", "A website and small apps with a database"],
  ["Your own domain", "Yes, one you already own. You set the records where you bought it", "Yes: you connect it at your host", "Yes: free for your website; SSL included"],
  ["Payments", "Yes, through a payment company such as Stripe. You connect it and look after it", "Yes: with your own Stripe account", "Yes, with a saved card and auto-recharge or a monthly top-up: a Stripe account in your name, set up from the chat. Refunds and price changes: from Claude or in Stripe, not from ChatGPT"],
  ["Email on your domain", "Not mentioned on OpenAI's page about Sites", "A separate service", "Yes, with a saved card and auto-recharge or a monthly top-up; your AI drafts the replies"],
  ["Use another AI later", "ChatGPT can export the code. Sites has no built-in backup of your data and files together", "Yes: it's your code, at your host", "Yes: Claude, ChatGPT, Grok and others work on the same company"],
  ["Cost next to your AI plan", "Hosting is free through 31 January 2027. After that, use above your plan's monthly allowance costs extra", "The host, the domain and Stripe's fees", "Free to start; usage above {{FREE_ALLOWANCE_USD}} a month at cost + 10%. On sales: {{FEE_SALES}}"],
  ["Pick it if", "You pay for ChatGPT and want a site today", "You like to choose each service, or you sell a lot", "You want site, email and payments in one place, or don't want to depend on one AI"]
];

const STEPS: [string, string][] = [
  ["Ask for a website", "On the web or in the desktop app: “Use @Sites to build a website for my printable planners, with a page per planner.”"],
  ["Check the preview, then publish", "A new site is private. Choose <b>Public</b> under <b>Share</b> when it's ready."],
  ["Add your domain", "In the site's settings, <b>Add domain</b>. Set the records it shows you where you bought the domain."],
  ["Connect payments", "Ask for a checkout with Stripe, on Stripe's own payment page. Refunds, taxes and customer questions are yours, says OpenAI. Pay once yourself before you share it."]
];

const FAQ: [string, string][] = [
  ["Can ChatGPT build a website on the free plan?", "It can write the code, but ChatGPT Sites, which puts it online, isn't in Free or Go. Put the code at a host yourself, or use OpenPolsia from Claude, also on Claude's Free plan."],
  ["Can I use my own domain with ChatGPT Sites?", "Yes, where OpenAI offers it. You must already own the domain: Sites doesn't sell them."],
  ["Can I sell on a ChatGPT Site?", "Yes, through a payment company such as Stripe. Card details may only go to that company, never through your site."],
  ["What does ChatGPT Sites cost?", `Hosting is free through 31 January 2027. From 1 February, OpenAI plans to charge for use above a monthly allowance: 125 credits on Plus. An own domain takes about 25 a month, a site with a database about 25, and 100,000 requests about 15. See ${out(COST, "OpenAI's rates")}.`],
  ["When is OpenPolsia the wrong choice?", "When you pay for ChatGPT and only need a site: use Sites. Also when you sell a lot and only want to pay Stripe's fees, or want a ready-made system for a large shop."],
  ["Can I use OpenPolsia inside ChatGPT?", `On Business, Enterprise and Edu, as a ${out(CUSTOM_MCP, "custom MCP server")} that your admin adds. OpenAI doesn't name Plus and Pro for that. See <a href="/chatgpt">the ChatGPT guide</a>.`],
  ["And Claude or Grok?", 'Claude needs a host for your own domain and payments. See <a href="/can-claude-build-a-website">the same question for Claude</a>, and <a href="/can-grok-build-a-website">for Grok</a>.']
];

export function chatgptWebsitePage(): string {
  const description = "Yes, on a paid plan: ChatGPT Sites builds and hosts your site, also on your own domain. Payments go through Stripe. Three ways side by side, with costs.";
  const body = `
  <section class="cw-top"><div class="wrap">
    <h1>Can ChatGPT build my website, put it on my domain and take payments?</h1>
    <p class="sec-sub">Yes, if you pay for ChatGPT. ChatGPT Sites builds the site, hosts it and puts it on a domain you own. For payments you connect a company such as Stripe yourself. On Free or Go, you need another way.</p>
  </div></section>
  <section class="sec cw"><div class="wrap">
    <h2>Three ways to do it</h2>
    <div class="tbl"><div class="tbl-scroll"><table><tr><th></th><th>ChatGPT Sites</th><th>ChatGPT + your own host and Stripe</th><th>OpenPolsia</th></tr>${ROWS.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</table></div></div>
    <p class="legal">OpenPolsia is ours. What ChatGPT does: from OpenAI's pages on ${out(SITES, "Sites")}, ${out(COST, "what Sites costs")} and ${out(CUSTOM_MCP, "custom MCP servers")}, read ${CHATGPT_WEBSITE_CHECKED}. We haven't built a shop with Sites ourselves.</p>
  </div></section>
  <section class="sec"><div class="wrap">
    <h2>With ChatGPT Sites, step by step</h2>
    <ol class="cw-steps">${STEPS.map(([h, p]) => `<li><b>${h}</b><p>${p}</p></li>`).join("")}</ol>
  </div></section>
  <section class="sec"><div class="wrap">
    <h2>When OpenPolsia fits better</h2>
    <div class="prose"><ul>
      <li><b>You want more than a site.</b> Email on your own domain, payments, files and visitor numbers are in the same place.</li>
      <li><b>You don't want to depend on one AI.</b> Claude, ChatGPT, Grok and others can work on the same company, and you can clone the code.</li>
      <li><b>You have no paid ChatGPT plan.</b> <a href="/claude">Claude's Free plan</a> allows one connector of your own.</li>
    </ul></div>
    <div class="ctas" style="margin-top:22px">${GET_STARTED}</div>
  </div></section>
  <section class="sec"><div class="wrap"><h2>Questions</h2>${faqBlock(FAQ)}<p class="note">More: <a href="/website">websites</a>, <a href="/domains">domains</a>, <a href="/payments">payments</a>, <a href="/pricing">pricing</a>.</p></div></section>
  <section class="band"><div class="wrap"><div><h2>Try it with your own AI</h2><p>Free to start, no card.</p></div><div class="ctas">${GET_STARTED}</div></div></section>
  <div class="wrap"><p class="legal">ChatGPT is a product of OpenAI. OpenPolsia is not affiliated with or endorsed by OpenAI.</p></div>`;
  return page({
    path: PATH,
    title: "Can ChatGPT build my website and take payments? | OpenPolsia",
    description,
    body,
    css: AI_WEBSITE_CSS,
    ld: [appLd(PATH, description), faqLd(FAQ)]
  });
}
