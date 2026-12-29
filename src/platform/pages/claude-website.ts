// /can-claude-build-a-website: the answer to a question people ask an AI
// word for word ("I already pay for Claude. Can it build my website, put it
// on my own domain and take payments, or do I need another tool?"). Three
// ways next to each other, also the two without us, and who should take
// those.
//
// Claude's side, all read 27 Dec 2026, from Anthropic's own pages only:
//   support.claude.com/en/articles/9547008-share-artifacts (who can open a
//     shared artifact, per plan; publish and embed code, for older artifacts
//     only; no own domain anywhere on it),
//   support.claude.com/en/articles/17153992-what-are-artifacts-and-how-do-i-use-them
//     (older = made in a chat before 16 Sep 2026; parts that use Claude or
//     save data; unpublishing deletes saved data),
//   code.claude.com/docs/en/artifacts (one page, calls to other servers
//     blocked),
//   academy.claude.com/use-cases/create-a-custom-webpage (Claude puts the
//     page online through the Netlify connector).
// Others, read 27 Dec 2026:
//   docs.netlify.com/manage/forms/usage-and-billing (forms free and unlimited
//     on credit-based plans),
//   wix.com/blog/how-to-make-a-website-with-claude-and-wix (its connector
//     makes and hosts a site from a chat; own domain and payments need a paid
//     Wix plan; nothing on artifacts),
//   claude.com/marketplace/connectors/wix (its connector also publishes a site
//     you built with code or another AI tool).
// Read them again before changing a row. Our side: capabilities.ts,
// clients.ts (/claude) and the price markers (price-pages.ts).
//
// Written naming OpenPolsia (brandText renames it on firmkit.ai).
import { appLd, faqBlock, faqLd, page } from "./site-kit";

const PATH = "/can-claude-build-a-website";
/** The day the pages of Anthropic, Netlify and Wix were read, as the page says it */
const CHECKED = "27 December 2026";

const WIX_PAGE = "https://www.wix.com/blog/how-to-make-a-website-with-claude-and-wix";

const GET_STARTED = `<a class="btn btn-ink" href="/start">Get started</a>`;

/** [what, Claude alone, Claude and your own accounts, Claude and OpenPolsia] */
const ROWS: [string, string, string, string][] = [
  ["What you get", "One page (an artifact), shared by link; on Claude's Free plan only docs, slides and sheets", "A full website, at a host you choose", "A website and small apps with a database"],
  ["Your own domain", "No: people open it at Claude's link", "Yes: you connect it at your host", "Yes: free for your website; SSL included"],
  ["Payments", "No checkout of its own", "Yes: with your own Stripe account, built in by Claude", "Yes, with a saved card and auto-recharge or a monthly top-up: a Stripe account in your name, set up from the chat; you approve every live change"],
  ["Email on your domain", "No", "A separate service", "Yes, with a saved card and auto-recharge or a monthly top-up; Claude drafts the replies"],
  ["Accounts you make", "None", "A host, Stripe, email and perhaps a domain seller", "OpenPolsia, and Stripe when you sell"],
  ["Cost next to Claude", "Nothing", "The host, the domain and Stripe's fees", "Free to start; usage above {{FREE_ALLOWANCE_USD}} a month at cost + 10%. On sales: {{FEE_SALES}}"],
  ["Pick it if", "You want to show something today", "You like to choose each service, or you sell a lot", "You want one place for all of it, and work alone"]
];

const STEPS: [string, string][] = [
  ['<a href="/claude">Add OpenPolsia to Claude</a>', "About a minute, no code. Claude's Free plan allows one connector of your own."],
  ["Ask for the site", "“I make printable planners. Make me a website with a page per planner, and show it to me first.”"],
  ["Put it on your domain", "“Put it on myplanners.com.” Claude tells you which records to set where you bought the domain, and checks them."],
  ["Take payments", "“Sell my 2027 planner as a download for $12.” It starts in test mode. Going live needs a saved card with auto-recharge or a monthly top-up, your details at Stripe, and your click."]
];

/** The page is already there, as an artifact: [the way, how, good for] */
const ARTIFACT_WAYS: [string, string, string][] = [
  ["Embed it", "Only for an older artifact, made in a chat before 16 September 2026, on Claude's Free, Pro, Max and Ultra plans. Click “Publish”, then “Get embed code”. Paste that into the website you already have and add your site to the allowed domains.", "You have a website and want one older tool or chart on it"],
  ["Upload it to a host", "Ask Claude for the page as one HTML file, upload it to a host such as Netlify and connect your domain there. A contact form needs the host's form service (Netlify's is free on its current plans). For each change you upload the file again, or let Claude do it with the host's connector, if it has one (Netlify does).", "One page that rarely changes"],
  ["Let Claude put it online", "With a connector that hosts sites. Wix's can make a site from what you describe, or publish one you already built; your own domain there needs a paid Wix plan. With OpenPolsia (ours), ask in the same chat: “Put this page on my website, with a contact form that saves every message.” You see a preview first. Later changes are one more message.", "A page you'll keep changing, or one that needs a form, your own domain or payments"]
];

const FAQ: [string, string][] = [
  ["Can Claude build a website without another tool?", "It can write one, and share it as a page with a link. For your own domain, a checkout or email, the site has to run somewhere else: a host you choose, Wix, or OpenPolsia."],
  ["Can I put a Claude artifact on my own domain?", 'Not with Claude alone: Anthropic\'s pages on artifacts mention no own domain. You can take its code to a host, to Wix (your own domain needs a paid plan there) or to a connector such as OpenPolsia, or embed an older artifact in a website you have. <a href="#artifact">Three ways</a>.'],
  ["Is OpenPolsia the only connector that builds a website?", `No. Wix has one too: Claude builds the site and Wix hosts it in your Wix account. Your own domain and payments need a paid Wix plan. From <a href="${WIX_PAGE}" target="_blank" rel="noopener">Wix's page</a>, read ${CHECKED}.`],
  ["Do I need to know how to code?", "Not with a connector: you ask in a chat. Claude Code with your own host gives you more control, but you look after the accounts and keys yourself."],
  ["Who owns the site, the domain and the Stripe account?", "With OpenPolsia, you do. The domain and the Stripe account are in your name, and Stripe pays out to your bank. The code is in a Git repo you can clone."],
  ["When is OpenPolsia the wrong choice?", "When you sell a lot and only want to pay Stripe's fees, when you want a ready-made system for a large shop, when you already have a host you like, or when your site is already at Wix."],
  ["What does OpenPolsia cost?", "{{COST_LINE}} On sales: {{FEE_SALES}}. Your Claude plan is separate."],
  ["Does this work in ChatGPT or Grok too?", 'Yes, and both also have their own way to put a site online (ChatGPT on a paid plan). See the same question for <a href="/can-chatgpt-build-a-website">ChatGPT</a> and for <a href="/can-grok-build-a-website">Grok</a>.']
];

/** Also chatgpt-website.ts's */
export const AI_WEBSITE_CSS = `
.cw-top{padding:72px 0 0}
.cw-top h1{font-size:clamp(32px,4.4vw,50px);line-height:1.08;max-width:24ch}
.cw-top .ctas{margin-top:24px}
.cw table{table-layout:fixed;min-width:760px}
.cw th:first-child,.cw td:first-child{width:17%}
.cw td{font-size:14.5px}
.cw-steps{margin-top:18px;padding-left:22px;display:grid;gap:14px;max-width:760px}
.cw-steps a{color:var(--forest)}
.cw-steps p{margin-top:4px}
`;

export function claudeWebsitePage(): string {
  const description = "Claude can write your website. Your own domain and payments need a host and Stripe, or a connector. Three ways, and how to put an artifact on your domain.";
  const body = `
  <section class="cw-top"><div class="wrap">
    <h1>Can Claude build my website, put it on my domain and take payments?</h1>
    <p class="sec-sub">Yes, but not by itself. Claude writes the site. A host puts it on your domain, and Stripe takes the payments. You can connect those yourself, or add a connector to Claude that brings all three together, such as OpenPolsia (ours) or Wix.</p>
    <div class="ctas">${GET_STARTED}</div>
  </div></section>
  <section class="sec cw"><div class="wrap">
    <h2>Three ways to do it</h2>
    <div class="tbl"><div class="tbl-scroll"><table><tr><th></th><th>Claude alone</th><th>Claude + your own host and Stripe</th><th>Claude + OpenPolsia</th></tr>${ROWS.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</table></div></div>
    <p class="legal">OpenPolsia is ours. What Claude does alone: from Anthropic's <a href="https://support.claude.com/en/articles/9547008-share-artifacts" target="_blank" rel="noopener">page on sharing</a> and <a href="https://code.claude.com/docs/en/artifacts" target="_blank" rel="noopener">page on artifacts in Claude Code</a>, read ${CHECKED}.</p>
  </div></section>
  <section class="sec"><div class="wrap">
    <h2>With OpenPolsia, step by step</h2>
    <ol class="cw-steps">${STEPS.map(([h, p]) => `<li><b>${h}</b><p>${p}</p></li>`).join("")}</ol>
  </div></section>
  <section class="sec cw" id="artifact"><div class="wrap">
    <h2>Already made the page in Claude? Put the artifact on your own domain</h2>
    <p class="sec-sub">An artifact you share opens at Claude's link. Three ways to get it onto your own site:</p>
    <div class="tbl"><div class="tbl-scroll"><table><tr><th>Way</th><th>How</th><th>Good for</th></tr>${ARTIFACT_WAYS.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</table></div></div>
    <p class="legal">Parts that ask Claude something or save data depend on Claude: at Claude's link, visitors may have to sign in for them or can't use them. If you move the page to another host, ask Claude to rebuild those parts. Don't unpublish an older artifact that has saved data you need: that deletes it. From Anthropic's <a href="https://support.claude.com/en/articles/9547008-share-artifacts" target="_blank" rel="noopener">page on sharing</a> and <a href="https://support.claude.com/en/articles/17153992-what-are-artifacts-and-how-do-i-use-them" target="_blank" rel="noopener">page on artifacts</a>, Netlify's <a href="https://docs.netlify.com/manage/forms/usage-and-billing/" target="_blank" rel="noopener">page on forms</a>, <a href="${WIX_PAGE}" target="_blank" rel="noopener">Wix's page</a> and <a href="https://claude.com/marketplace/connectors/wix" target="_blank" rel="noopener">its connector's page at Claude</a>, read ${CHECKED}.</p>
  </div></section>
  <section class="sec"><div class="wrap">
    <h2>With your own accounts</h2>
    <div class="prose"><p>Ask Claude to walk you through it. Anthropic shows how Claude can <a href="https://academy.claude.com/use-cases/create-a-custom-webpage" target="_blank" rel="noopener">put a page online through Netlify</a>. For a shop, use Claude Code, a host and your own Stripe account. You pay no fee to us, and each service sends its own bill.</p></div>
  </div></section>
  <section class="sec"><div class="wrap"><h2>Questions</h2>${faqBlock(FAQ)}<p class="note">More: <a href="/website">websites</a>, <a href="/domains">domains</a>, <a href="/payments">payments</a>, <a href="/pricing">pricing</a>.</p></div></section>
  <section class="band"><div class="wrap"><div><h2>Try it in your Claude</h2><p>Free to start, no card.</p></div><div class="ctas">${GET_STARTED}</div></div></section>
  <div class="wrap"><p class="legal">Claude is a product of Anthropic. OpenPolsia is not affiliated with or endorsed by Anthropic.</p></div>`;
  return page({
    path: PATH,
    title: "Can Claude build my website and take payments? Three ways | OpenPolsia",
    description,
    body,
    css: AI_WEBSITE_CSS,
    ld: [appLd(PATH, description), faqLd(FAQ)]
  });
}
