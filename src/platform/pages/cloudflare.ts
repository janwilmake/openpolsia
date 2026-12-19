// /cloudflare: moving Workers from your own Cloudflare account into a
// company here. The comparison, the steps with the tools that do them,
// who should stay, a FAQ; HowTo and FAQPage JSON-LD. The story and the
// learnings behind it are the blog post (blog/moving-from-cloudflare-to-
// firmkit.md); this page is the evergreen part, so the post doesn't
// repeat it. Served through brandText like the other guides (guides.ts).
//
// Facts: what an app runs and its limits from skills/start-my-business/
// apps.md and apps.ts (MAX_APP_FILES, MAX_APP_BYTES_PAID, cpu_ms); what
// isn't built yet from TODO.md; the speed from the first blog post. Check
// them again when the limits change.
import { appLd, claudeAddUrl, esc, faqBlock, faqLd, page, section, type FooterLinks } from "./site-kit";

/** Add to Claude, counted as this page's (?ref=cloudflare) */
export const CLOUDFLARE_ADD = esc(claudeAddUrl("cloudflare"));

/** The blog post with the story and the learnings */
export const CLOUDFLARE_POST = "/blog/moving-from-cloudflare-to-firmkit";

/** The steps: name, what, the tools (real tool names; check-dashboard checks them) */
export const CLOUDFLARE_STEPS: [string, string, string[]][] = [
  ["Inventory", "Routes, custom domains, KV, D1, R2, Durable Objects, queues, crons, vars and secret names. Your AI reads them with wrangler.", []],
  ["Repo", "The repo, with every branch, tag and commit.", ["importRepo"]],
  ["Preview", "The code as it is deployed, which isn't always what's in git.", ["deployApp", "testApp"]],
  ["Secrets", "Names in the config, each value by a one-time link.", ["uploadSecretLink"]],
  ["Data", "KV, R2, D1 and Durable Objects, with the move kit on the old Worker. Big data copies in the background and resumes where it stopped.", ["importAppData"]],
  ["Compare", "Old against new on every important path: status and body.", ["testApp"]],
  ["Go live", "Make it live, then copy the data once more.", ["promoteApp", "importAppData"]],
  ["Switch", "One hostname at a time, certificate first, with a probe running.", ["setupDomain", "domainStatus"]],
  ["Watch", "Errors and usage after a day, and after a week.", ["appLogs", "appUsage"]],
  ["Delete", "The old Worker after 7 clean days. Export KV first; drain or purge a queue before you delete it.", []]
];

const CSS = `
.cf-top{padding:72px 0 0}
.cf-top h1{font-size:clamp(34px,4.6vw,54px);line-height:1.06;max-width:22ch}
.cf-top .ctas{margin-top:24px;display:flex;gap:12px;flex-wrap:wrap;align-items:center}
.cf table{table-layout:fixed;min-width:620px}
.cf th:first-child,.cf td:first-child{width:22%}
.cf td small{color:var(--muted);font-size:13.5px}
.cf td code{white-space:nowrap}
.cf .prose ul{margin-top:16px}
`;

export function cloudflarePage(footer: FooterLinks): string {
  const compare: [string, string, string][] = [
    ["Setup", "An account, API tokens, wrangler, DNS by hand", "One connector in your AI: no account, no keys"],
    ["Around the code", "Domain, email, payments and repo: each set up by you", "One company: domain, email, Stripe, a repo with history, previews, rollback, a 7-day trash"],
    ["Runs", "Everything Cloudflare has", "Workers with assets, KV, D1, R2, Durable Objects, queues, crons and vars, from your wrangler config as it is; email handlers, once you point an address at the app"],
    ["Not yet", "", "Service bindings, Node built-ins, .wasm, Containers, Workflows, Vectorize, Hyperdrive"],
    ["Size", "Cloudflare's limits", "10 MB and 300 files an app; 1 s of CPU a request (5 s for paying companies); 128 MB of memory"],
    ["Firewall", "WAF rules, rate limits and challenges per hostname", `A "block" list per app: header, user agent, country, path, IP. No challenges or rate limits per path yet`],
    ["Speed", "The baseline", `The same engine: about 1 ms more when warm; a first visit to a new server is slower (<a href="${CLOUDFLARE_POST}">measured</a>)`],
    ["Price", "Workers Paid $5 a month, then usage", 'Companies free; usage above {{FREE_ALLOWANCE_USD}} a month at cost + 10% (<a href="/pricing">pricing</a>)']
  ];
  const faq: [string, string][] = [
    ["Do I lose my Durable Objects?", "No. Classes and bindings work as they are. Their data moves with the move kit (firmkit-move) on the old Worker: each object exports itself, then, after you freeze writes, a second pass copies what changed."],
    ["What about my domain and www?", 'It stays yours. You switch one hostname at a time, certificate first, while the old Worker still serves. One address is the main one, bare or www; the other redirects to it, path and query kept. Rules on your own zone stop applying: put them in the app\'s settings as a "block" list.'],
    ["What does it cost?", 'Companies are free. Usage above {{FREE_ALLOWANCE_USD}} a month is paid from one wallet at cost + 10%; small apps with code run free; email, payments, outgoing requests and scheduled jobs need a saved card. A Worker with lots of bot traffic costs more than on your own account: block bots first. See <a href="/pricing">pricing</a>.'],
    ["What isn't supported yet?", "Service bindings, Node built-ins (nodejs_compat), .wasm imports, npm modules over 1.5 MB, Containers, Workflows, Vectorize and Hyperdrive. An app is at most 10 MB and 300 files."],
    ["Does my repo come along?", "Yes, with every branch, tag and commit. Keep a popular GitHub repo where it is if people link to it."]
  ];
  const compareRows = compare.map(([what, cf, ours]) => `<tr><td>${what}</td><td>${cf || "<small>All there</small>"}</td><td>${ours}</td></tr>`).join("");
  const stepRows = CLOUDFLARE_STEPS.map(
    ([name, what, tools], i) => `<tr><td>${i + 1}. ${name}</td><td>${what}</td><td>${tools.length ? tools.map((t) => `<code>${t}</code>`).join(" ") : "<small>Cloudflare</small>"}</td></tr>`
  ).join("");
  const body = `
  <section class="cf-top"><div class="wrap">
    <h1>Move Cloudflare Workers to OpenPolsia</h1>
    <p class="sec-sub">A comparison and a migration guide. Your wrangler config works as it is; your AI does the steps.</p>
    <div class="ctas"><a class="btn btn-ink" href="${CLOUDFLARE_ADD}" target="_blank" rel="noopener">Add to Claude</a><a href="${CLOUDFLARE_POST}">How I moved mine</a></div>
  </div></section>
${section({ cls: "cf", h2: "Cloudflare or OpenPolsia", body: `<div class="tbl"><div class="tbl-scroll"><table><tr><th></th><th>Your own Cloudflare account</th><th>OpenPolsia</th></tr>${compareRows}</table></div></div>` })}
${section({
  cls: "cf",
  id: "steps",
  h2: "The move, step by step",
  sub: `One Worker at a time. Tell your AI: “Move my Cloudflare Worker X to OpenPolsia.”`,
  body: `<div class="tbl"><div class="tbl-scroll"><table><tr><th>Step</th><th>What</th><th>Tool</th></tr>${stepRows}</table></div></div>`
})}
${section({
  cls: "cf",
  h2: "Who should stay on Cloudflare",
  body: `<div class="prose"><ul>
      <li>Your Worker needs something from “Not yet”, more than 10 MB, or more than 5 s of CPU.</li>
      <li>You need firewall rules, rate limits or challenges per hostname.</li>
      <li>Lots of traffic you can't block by header, user agent, country or IP: it costs more here.</li>
      <li>You don't need a company around the code.</li>
    </ul></div>`
})}
${section({ h2: "Questions", body: faqBlock(faq) })}
  <section class="band"><div class="wrap"><div><h2>Move your first Worker</h2><p>In the AI you already use.</p></div><div class="ctas"><a class="btn btn-ink" href="${CLOUDFLARE_ADD}" target="_blank" rel="noopener">Add to Claude</a></div></div></section>
  <div class="wrap"><p class="legal">Cloudflare is a trademark of Cloudflare, Inc., named only to compare. OpenPolsia runs on Cloudflare and is not affiliated with or endorsed by it.</p></div>`;
  const description = "Move Workers from your own Cloudflare account to OpenPolsia: what you get and give up, the steps with the tools, who should stay, and the FAQ.";
  const howTo = {
    "@type": "HowTo",
    name: "Move a Cloudflare Worker to OpenPolsia",
    step: CLOUDFLARE_STEPS.map(([name, what], i) => ({ "@type": "HowToStep", position: i + 1, name, text: what }))
  };
  return page({
    path: "/cloudflare",
    title: "Move Cloudflare Workers to OpenPolsia: comparison and migration guide",
    description,
    body,
    footer,
    css: CSS,
    ld: [appLd("/cloudflare", description), howTo, faqLd(faq)]
  });
}
