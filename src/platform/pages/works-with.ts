// /works-with: what OpenPolsia doesn't do yet, and the official MCP server
// to add next to it in the same AI for each (business-fit.ts, from
// Firmkit company files: research/business-types.md), then which connectors a
// one-person business needs in Claude, job by job (BY_JOB). One CTA. Served
// through brandText like the other guides (guides.ts), so firmkit.ai says
// Firmkit; listed in the sitemap with them.
import { COMPANIONS, gapsWithCompanions } from "../business-fit";
import { appLd, esc, faqBlock, faqLd, page, section, claudeAddUrl } from "./site-kit";

/** The day the outside pages for BY_JOB were read */
const JOBS_CHECKED = "27 December 2026";

/** "Which connectors should I add to Claude to run my one-person business?",
 *  a question people ask an AI word for word: [job, you already have it, you
 *  don't yet]. Anthropic's side: its small-business article of 15 Sept 2026
 *  (names Wix, Stripe, Xero, QuickBooks, Google Workspace, Microsoft 365),
 *  its page on custom connectors (Free: one) and its Wix and Xero listings
 *  (Wix: site, domain, payments; Xero: read-only). Read them again before
 *  changing a row. Our side: capabilities.ts, skills/bookkeeping. */
const BY_JOB: [string, string, string][] = [
  ["Website", "Wix, if your site is there", 'OpenPolsia or Wix. With OpenPolsia, Claude writes <a href="/website">the site</a> and we host it'],
  ["Your own domain", "Keep it where you bought it; Claude tells you which records to set", 'OpenPolsia: <a href="/domains">buy one from the chat</a>, with a saved card. Or Wix, for a Wix site'],
  ["Business email", "Gmail or Microsoft 365", 'OpenPolsia: <a href="/email">an address for your company</a>; replies are drafts you approve'],
  ["Taking payments", "Stripe, for the account you have", 'OpenPolsia sets up <a href="/payments">Stripe in your name</a>. Our fee: {{FEE_SALES}}. Or Wix, for a Wix site'],
  ["Bookkeeping", "Xero (read-only) or QuickBooks (US only)", "The same two. OpenPolsia isn't accounting software; it can make a simple overview of sales and expenses for your accountant. That needs a saved card with a top-up or auto-recharge"]
];

/** Add to Claude, counted as this page's (?ref=works-with) */
export const WORKS_WITH_ADD = esc(claudeAddUrl("works-with"));

export function worksWithPage(): string {
  const rows = gapsWithCompanions()
    .map((g) => {
      const tools = g.use
        .map((id) => {
          const x = COMPANIONS[id];
          const tags = `<span class="tag">Official</span>${x.beta ? ' <span class="tag dim">Beta</span>' : ""}`;
          // One click in Claude's or Grok's own directory, where it is listed
          const add = [x.claude && `<a href="${esc(x.claude)}" target="_blank" rel="noopener">Claude</a>`, x.grok && `<a href="${esc(x.grok)}" target="_blank" rel="noopener">Grok</a>`].filter(Boolean).join(" · ");
          return `<div><a href="${esc(x.docs)}" target="_blank" rel="noopener">${esc(x.name)}</a> ${tags}${x.url ? ` <code>${esc(x.url.replace(/^https:\/\//, ""))}</code>` : ` <small>${esc(x.note)}</small>`}${add ? ` <small>Add in ${add}</small>` : ""}</div>`;
        })
        .join("");
      // Where it stands here, per network (social-networks)
      const here = g.networks ? `<div><small>Here: ${g.networks.map((n) => `${esc(n.name)}: ${esc(n.status)}`).join(" · ")}</small></div>` : "";
      return `<tr><td>${esc(g.label)}${here}</td><td>${tools}</td></tr>`;
    })
    .join("");
  const faq: [string, string][] = [
    ["Why another MCP server?", "Your AI uses several connectors at once: OpenPolsia for the website, email and payments, the vendor's own server for the rest."],
    ["How do I add one?", "Where it says Add in Claude or Grok: one click in that AI's own directory, then sign in at the vendor. Otherwise paste the URL as a custom connector (Claude: Customize → Connectors → + Add → Add custom connector). Your AI tells you which one when you need it."],
    ["Which connectors does a one-person business need in Claude?", "Connect the tools you already use, such as Gmail, Stripe or Xero. For what you don't have yet (a website, a domain, a company inbox, payments) add OpenPolsia, or a separate service for each."],
    ["When do I not need OpenPolsia?", "When you already have a website, a domain, an inbox and payments you're happy with. Then the connectors of those tools are enough. Or when you'd rather build on Wix: its connector makes a website too, and Wix does domains and payments."],
    ["How many connectors can I add on Claude's Free plan?", "One custom connector, the kind you add by its URL. OpenPolsia is a custom connector."],
    ["Are the other servers made by OpenPolsia?", "No. Those in the first table are each the vendor's own server, with its own account and prices. Several are in beta. The Microsoft 365 connector in Claude is made by Anthropic."]
  ];
  const body = `
  <section class="sec"><div class="wrap">
    <h1>Works with your other tools</h1>
    <p class="sec-sub">What OpenPolsia doesn't do yet, and the vendor's own MCP server to add next to it. Running a one-person business from Claude? <a href="#claude">Which connectors you need, job by job</a>.</p>
    <p style="margin-top:20px"><a class="btn btn-ink" href="${WORKS_WITH_ADD}" target="_blank" rel="noopener">Add to Claude</a></p>
    <div class="tbl"><div class="tbl-scroll"><table><tr><th>You need</th><th>Add this MCP server</th></tr>${rows}</table></div></div>
    <p class="note">No official server yet for Google Business Profile, or for restaurant delivery and reservations.</p>
  </div></section>
  <section class="sec"><div class="wrap">
    <h2 id="claude">Which connectors does a one-person business need in Claude?</h2>
    <p class="sec-sub">Start with the tools you already use. Add something new only for what you don't have yet.</p>
    <div class="tbl"><div class="tbl-scroll"><table><tr><th>Job</th><th>You already have it: connect</th><th>You don't have it yet</th></tr>${BY_JOB.map(([job, have, not]) => `<tr class="job"><td><b>${job}</b></td><td>${have}</td><td>${not}</td></tr>`).join("")}</table></div></div>
    <p class="legal">OpenPolsia is ours. The other connectors: from Anthropic's <a href="https://claude.com/resources/articles/claude-for-small-business-launches-new-workflows-integrations-and-training-programs" target="_blank" rel="noopener">article on Claude for small business</a> and <a href="https://claude.com/marketplace/connectors/wix" target="_blank" rel="noopener">Wix's listing</a>; US only: from <a href="${esc(COMPANIONS.quickbooks.docs)}" target="_blank" rel="noopener">Intuit</a>. Claude's Free plan allows <a href="https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp" target="_blank" rel="noopener">one custom connector</a>, and OpenPolsia is one. Read ${JOBS_CHECKED}.</p>
  </div></section>
${section({ h2: "Questions", body: faqBlock(faq) })}
  <div class="wrap"><p class="legal">Names are their owners' trademarks, shown only to say OpenPolsia works next to them. OpenPolsia is not affiliated with or endorsed by them. Checked on the vendors' own pages, 7 December 2026; Claude and Grok listings, 16 December 2026.</p></div>`;
  const description = "Which connectors to add to Claude for a one-person business, job by job, and the official MCP servers for e-signatures, SMS, shipping, accounting and more.";
  return page({ path: "/works-with", title: "Claude connectors and MCP servers for a small business | OpenPolsia", description, body, ld: [appLd("/works-with", description), faqLd(faq)] });
}

