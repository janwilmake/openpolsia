// The landing page (public/mcp.html, at / and at /mcp for browsers) with
// what it shares with the guide pages (site-kit.ts): "Other AI clients" next
// to Add to Claude, and the "Also works in" row of client logos under the
// buttons. Add to Claude stays the one big button. The page keeps its own
// headline and forest animation; its markers (<!--lp:...-->) say where each
// part goes. Written naming OpenPolsia; the worker serves it through
// brandText like before. The "Also works in" row is on the signed-in /mcp
// page too (account-pages.ts): alsoWorksIn and ALSO_CSS.

import { CLIENTS } from "./clients";
import { LOGOS_CSS, icon, logo } from "./site-kit";

/** The clients in the "Also works in" row, in this order; the rest are "+N" */
const ALSO = ["/chatgpt", "/cursor", "/claude-code", "/codex", "/gemini", "/copilot", "/perplexity"];

/** The "Also works in" row's look, with the logos' (needs the page's
 *  --sans, --muted, --rule and --ink) */
export const ALSO_CSS = `${LOGOS_CSS}
.also{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:22px;font-family:var(--sans);font-size:13px;color:var(--muted)}
.also span{margin-right:4px}
.also .tile{width:34px;height:34px;border-radius:9px;transition:transform .15s ease}
.also .tile:hover{transform:translateY(-2px)}
.also .tile .logo{width:18px;height:18px}
.also .more{display:inline-grid;place-items:center;height:34px;padding:0 10px;border-radius:9px;border:1px solid var(--rule);color:var(--ink);text-decoration:none;font-weight:600}
`;

/** "Also works in": the clients' logos, each to its guide, and "+N" to
 *  /agents for the rest (Claude has the big button). */
export function alsoWorksIn(): string {
  const shown = ALSO.map((p) => CLIENTS.find((c) => c.path === p)!).filter(Boolean);
  const rest = CLIENTS.length - shown.length - 1;
  return `<div class="also"><span>Also works in</span>${shown.map((c) => `<a class="tile" href="${c.path}" title="${c.name}">${logo(c.logo, c.name)}</a>`).join("")}<a class="more" href="/agents" title="All AI clients">+${rest}</a></div>`;
}

const CSS = `
.cta2{display:inline-flex;align-items:center;gap:6px;font-family:var(--sans);font-size:15px;font-weight:500;color:var(--muted);text-decoration:none;border:1px solid var(--rule);border-radius:999px;padding:10px 16px;transition:border-color .15s ease,color .15s ease}
.cta2:hover{color:var(--ink);border-color:var(--muted)}
.cta2 .ico{width:16px;height:16px}
.hint a{color:var(--muted)}
.hint a:hover{color:var(--ink)}
`;

export function landingHTML(page: string): string {
  return page
    .replace("<!--lp:head-->", `<style>${ALSO_CSS}${CSS}</style>`)
    .replace("<!--lp:cta2-->", `<a class="cta2" href="/agents">Other AI clients${icon("arrow")}</a>`)
    .replace("<!--lp:also-->", alsoWorksIn());
}
