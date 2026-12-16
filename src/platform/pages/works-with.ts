// /works-with: what OpenPolsia doesn't do yet, and the official MCP server
// to add next to it in the same AI for each (business-fit.ts, from
// Firmkit company files: research/business-types.md). One compact table and one CTA. Served
// through brandText like the other guides (guides.ts), so firmkit.ai says
// Firmkit; listed in the sitemap with them.
import { COMPANIONS, gapsWithCompanions } from "../business-fit";
import { appLd, esc, faqBlock, faqLd, page, section, claudeAddUrl, type FooterLinks } from "./site-kit";

/** Add to Claude, counted as this page's (?ref=works-with) */
export const WORKS_WITH_ADD = esc(claudeAddUrl("works-with"));

export function worksWithPage(footer: FooterLinks): string {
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
    ["Are these made by OpenPolsia?", "No. Each is the vendor's own server, with its own account and prices. Several are in beta."]
  ];
  const body = `
  <section class="sec"><div class="wrap">
    <h1>Works with your other tools</h1>
    <p class="sec-sub">What OpenPolsia doesn't do yet, and the vendor's own MCP server to add next to it.</p>
    <p><a class="btn btn-ink" href="${WORKS_WITH_ADD}" target="_blank" rel="noopener">Add to Claude</a></p>
    <div class="tbl"><div class="tbl-scroll"><table><tr><th>You need</th><th>Add this MCP server</th></tr>${rows}</table></div></div>
    <p class="note">No official server yet for Google Business Profile, or for restaurant delivery and reservations.</p>
  </div></section>
${section({ h2: "Questions", body: faqBlock(faq) })}
  <div class="wrap"><p class="legal">Names are their owners' trademarks, shown only to say OpenPolsia works next to them. OpenPolsia is not affiliated with or endorsed by them. Checked on the vendors' own pages, 7 December 2026; Claude and Grok listings, 16 December 2026.</p></div>`;
  const description = "The official MCP servers to add next to OpenPolsia for what it doesn't do yet: e-signatures, SMS, shipping, a till, accounting, ads and more.";
  return page({ path: "/works-with", title: "OpenPolsia works with: MCP servers for the rest of your business", description, body, footer, ld: [appLd("/works-with", description), faqLd(faq)] });
}

