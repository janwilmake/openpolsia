// Page checks (no browser needed): node scripts/check-dashboard.mjs
// Since the move to Claude (research/mcp-only.md, steps 8 and 9) the
// signed-in pages are two: /dashboard serves one screen (pages/moved.ts),
// and the domain page (/dashboard/:id/domain), where Connect with
// Cloudflare comes back. The worker's routes are in scripts/move-test.ts.
// - The moved screen: OpenPolsia moved to Claude, Add to Claude with the
//   landing page's own link, the Code tab hint, connected agents with
//   Revoke (escaped), Billing, Sign out; a notice only from the fixed list;
//   no paragraphs of explanation; its inline script parses.
// - The domain page (domain-page.ts) and its panel renderer
//   (renderDomainPanel, domain-panel.ts): short steps with one record table
//   (www and the bare domain together), Connect with Cloudflare, the "Try
//   again" notices; DNS text and Cloudflare's words are escaped; its inline
//   script parses.
// - The docs page (/docs, public/docs.html): every tool it names is a real
//   one, every real tool is named, the safety and support lines, relative
//   links to our own pages; every public page's footer links it.
// - The guides (pages/guides.ts): one page per AI client and the
//   comparisons, each with its title, description and the one-liner; a
//   client page's connector URL carries its own ?ref; /docs, /agents and the
//   landing page's footer link them. (Served on both brands: the sites check.)
import { build } from "esbuild";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "op-dash-"));
const entry = join(dir, "entry.ts");
writeFileSync(
  entry,
  [
    `export { DOMAIN_PANEL_SCRIPT } from ${JSON.stringify(join(root, "src/capabilities/domains/pages/domain-panel.ts"))};`,
    `export { domainPageHTML } from ${JSON.stringify(join(root, "src/capabilities/domains/pages/domain-page.ts"))};`,
    `export { buildGuide } from ${JSON.stringify(join(root, "src/capabilities/domains/domain-guide.ts"))};`,
    `export { movedPageHTML, movedNotice, ADD_TO_CLAUDE_URL } from ${JSON.stringify(join(root, "src/platform/pages/moved.ts"))};`,
    `export { TOOL_META } from ${JSON.stringify(join(root, "src/mcp/mcp-tool-meta.ts"))};`,
    `export { GUIDE_PAGES, CLIENT_GUIDES } from ${JSON.stringify(join(root, "src/platform/pages/guides.ts"))};`
  ].join("\n")
);
await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "neutral", outfile: join(dir, "out.mjs"), logLevel: "error" });
const m = await import(pathToFileURL(join(dir, "out.mjs")).href);
rmSync(dir, { recursive: true, force: true });

let failures = 0;
const check = (name, ok, detail) => {
  if (ok) console.log("ok   " + name);
  else {
    failures++;
    console.log("FAIL " + name + (detail ? "\n" + detail : ""));
  }
};

// ---------- The moved screen (what /dashboard serves now) ----------
{
  const grants = [
    { id: "g1", client: 'Claude <img src=x onerror="alert(1)">', createdAt: "2026-12-01T00:00:00Z", lastUsedAt: "2026-12-05T10:00:00Z" },
    { id: 'g"2', client: "Cursor", createdAt: "2026-12-01T00:00:00Z", lastUsedAt: null }
  ];
  const html = m.movedPageHTML({ user: "Ada <b>", grants, notice: m.movedNotice(new URLSearchParams("billing=success")) });
  const landing = readFileSync(join(root, "public/mcp.html"), "utf8");
  check("moved screen: the title says it moved to Claude", html.includes("<h1>OpenPolsia moved to <em>Claude</em></h1>"));
  check(
    "moved screen: Add to Claude uses the landing page's own link (new tab), with the Code tab hint",
    landing.includes(m.ADD_TO_CLAUDE_URL.replace(/&/g, "&amp;")) &&
      html.includes(`href="${m.ADD_TO_CLAUDE_URL.replace(/&/g, "&amp;")}" target="_blank" rel="noopener"`) &&
      html.includes("Then open the Code tab in the Claude app.")
  );
  check(
    "moved screen: one compact row per agent, escaped, with Revoke",
    html.includes("Claude &lt;img src=x onerror=&quot;alert(1)&quot;&gt;") && !html.includes("<img src=x") && html.includes('data-grant="g&quot;2"') && html.includes("not used yet") && html.includes("used 2026-12-05") && (html.match(/>Revoke<\/button>/g) || []).length === 2
  );
  check("moved screen: Billing (Stripe's portal) and Sign out", html.includes("fetch('/api/billing/portal'") && html.includes(">Billing</a>") && html.includes("fetch('/api/auth/sign-out'") && html.includes(">Sign out</a>"));
  check("moved screen: the user's name escaped", html.includes("Ada &lt;b&gt;") && !html.includes("Ada <b>"));
  check("moved screen: one notice line, nothing else to read", (html.match(/<p[ >]/g) || []).length === 1 && html.includes('<p class="notice">Subscribed. Thank you.</p>'));
  check("moved screen: unknown return values show nothing", m.movedNotice(new URLSearchParams("billing=<script>&payments=x")) === null);
  let parses = true;
  for (const [, js] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    try {
      new Function(js);
    } catch {
      parses = false;
    }
  }
  check("moved screen: its inline script parses", parses);
}

// ---------- The domain page ----------
const EVIL = `"><script>alert(1)</script><img src=x onerror=alert(2)>'`;
const t = "2026-11-30T10:15:00.000Z";
const version = (id) => ({ id, hash: "abc", files: 3, bytes: 1200, created_at: t });
const app = (o) => ({
  main: false, kind: "static", folder: "apps/x", database: false, previewUrl: null, previewToken: null, liveUrl: null,
  preview: null, production: null, previewAhead: false, canRollback: false, databaseBytes: { preview: 0, production: 0 },
  disabled: null, lastError: null, ...o
});
// A DomainStatus (domain-setup.ts) as the domain page gets it, with the real guide
const domain = (o) => ({
  app: "site", env: "production", hostname: "www.acme.example", zone: "acme.example", provider: { key: o.providerKey || "godaddy", name: "GoDaddy" },
  live: true, stage: "live", stageLabel: "Live.", verified: true, status: "active", sslStatus: "active", setupMethod: null,
  guide: m.buildGuide({ hostname: o.hostname || "www.acme.example", zone: "acme.example", provider: o.providerKey || "godaddy" }), diagnosis: null,
  bare: { possible: true, hostname: "acme.example", added: false, live: false, ok: false, mode: "forward" },
  badge: "live", problem: null,
  checkedAt: t, createdAt: t, releaseAt: null, ...o
});
const pending = (o) => domain({
  live: false, stage: "record", stageLabel: "Waiting for the record.", badge: "action", problem: EVIL,
  diagnosis: { stage: "record", summary: EVIL, recordOk: false, checks: [{ ok: false, title: "x", line: EVIL, weSee: "WE_SEE_PROSE", weNeed: EVIL, fix: EVIL }], apex: null },
  ...o
});
// What the dashboard card gets (domainSummary in domain-setup.ts)

// The panel's own renderer (what the founder sees on the domain page), in a stub browser
const panelWin = {};
new Function("window", "document", "location", "history", "navigator", "MutationObserver", m.DOMAIN_PANEL_SCRIPT)(
  panelWin,
  { readyState: "complete", querySelectorAll: () => [], body: { contains: () => true } },
  { search: "", pathname: "/dashboard/c1/domain", hash: "" },
  {},
  {},
  undefined
);
const render = (st, extra = {}) => panelWin.renderDomainPanel({ id: "dp", company: "c1", app: "site", env: "production", status: st, eligible: true, copy: {}, seq: 0, ...extra });
const atCf = pending({ providerKey: "cloudflare", provider: { key: "cloudflare", name: "Cloudflare" }, bare: { possible: true, hostname: "acme.example", added: true, live: false, ok: false, mode: "flatten" } });
const panels = {
  live: render(domain({})),
  "pending, at Cloudflare": render(atCf, { cf: true }),
  "pending, at Cloudflare, by hand": render(atCf, { cf: true, manual: true }),
  "pending, GoDaddy": render(pending({})),
  "pending, odd hostname": render(pending({ hostname: EVIL + ".acme.example" })),
  "no domain, form": render(null, { typed: EVIL }),
  "not eligible": render(null, { eligible: false }),
  "replace question": render(pending({}), { replace: { state: "s", info: { hostname: "www.acme.example", conflicts: [{ type: "CNAME", name: EVIL, content: EVIL }], locked: [EVIL] } } }),
  "worker domain": render(atCf, { cf: true, notice: { code: "worker_domain", state: "x".repeat(43), locked: ["www.acme.example", EVIL] } }),
  "worker bare": render(atCf, { cf: true, notice: { code: "worker_bare", state: "x".repeat(43), locked: ["acme.example"] } }),
  "cloudflare refused": render(atCf, { cf: true, notice: { code: "records_failed", state: "x".repeat(43), error: EVIL } }),
  "expired": render(atCf, { cf: true, notice: { code: "expired" } })
};
for (const [name, html] of Object.entries(panels)) {
  check(`domain panel renders and escapes: ${name}`, typeof html === "string" && html.length > 20 && !html.includes("<script>alert") && !html.includes("<img src=x") && !html.includes("WE_SEE_PROSE"), html);
}
check(
  "domain panel at Cloudflare: one button for www and the bare domain, steps folded away",
  panels["pending, at Cloudflare"].includes("Connect with Cloudflare") && panels["pending, at Cloudflare"].includes("www.acme.example and acme.example in one go") && !panels["pending, at Cloudflare"].includes("<ol>")
);
const byHand = panels["pending, at Cloudflare, by hand"];
check(
  "domain panel steps: at most 4, one table with www and @ (Proxy: DNS only)",
  (byHand.match(/<li>/g) || []).length <= 4 &&
    (byHand.match(/<table/g) || []).length === 1 &&
    byHand.includes("<th>Proxy</th>") &&
    byHand.includes("<code>www</code>") &&
    byHand.includes("<code>@</code>") &&
    byHand.includes("DNS only") &&
    !/Also make|Good to know|We see|We need|What to do/.test(byHand)
);
const godaddy = panels["pending, GoDaddy"];
check("domain panel steps at GoDaddy: forwarding is a step, no Proxy column, no extra bare-domain step", godaddy.includes("Forward acme.example (without www)") && !godaddy.includes("<th>Proxy</th>") && (godaddy.match(/<li>/g) || []).length === 4 && !godaddy.includes("Also make"));
check("domain panel: what's wrong in one line (no we see / we need prose)", godaddy.includes('<div class="dp-problem">') && !godaddy.includes("WE_SEE_PROSE"));
check("domain panel without a domain: the form says www and the bare domain come together", panels["no domain, form"].includes("With and without www.") && panels["no domain, form"].includes("data-dp=\"connect\""));
check(
  "worker domain: one line (remove the Worker's custom domain in Cloudflare, then Try again)",
  panels["worker domain"].includes("Remove the Worker&#39;s custom domain www.acme.example and ") && panels["worker domain"].includes(" in Cloudflare, then Try again.") && panels["worker domain"].includes('data-dp="cf-again"') && !panels["worker domain"].includes("<ol>")
);
check(
  "worker bare: www done, the bare domain's line",
  panels["worker bare"].includes("Done for www.acme.example. Remove the Worker&#39;s custom domain acme.example in Cloudflare, then Try again.")
);
check("cloudflare refused: Cloudflare's own words (escaped) and Try again", panels["cloudflare refused"].includes("Cloudflare refused the change: &quot;&quot;&gt;&lt;script&gt;") && panels["cloudflare refused"].includes("Try again"));
const atCfNoBare = render({ ...atCf, bare: { ...atCf.bare, added: false } }, { cf: true });
check("Cloudflare box without the bare domain added: only www is promised", atCfNoBare.includes("We add the record for www.acme.example.") && !atCfNoBare.includes("in one go"));
const bareFailed = render(atCf, { cf: true, notice: { code: "bare_failed", state: "x".repeat(43), error: "quota" } });
check("bare domain refused: www done, Cloudflare's words, Try again", bareFailed.includes("Done for www.acme.example. Cloudflare refused the record for acme.example: &quot;quota&quot;") && bareFailed.includes("Try again"));
check("not cloudflare: no Try again", !render(atCf, { cf: true, notice: { code: "not_cloudflare" } }).includes("Try again"));
check("bare domain added: one line with Stop using it", panels["pending, at Cloudflare"].includes("acme.example (without www): waiting for its record") && panels["pending, at Cloudflare"].includes("Stop using it"));

// The domain page: light and dark, back link, both sections, script parses
const pageHtml = m.domainPageHTML({
  company: { id: "c1", name: "Acme </script><script>alert(1)</script>" },
  app: "site",
  eligible: true,
  inactive: false,
  cloudflare: true,
  production: atCf,
  preview: null,
  showPreview: true
});
const pageScripts = [...pageHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
let pageOk = pageScripts.length === 1;
for (const src of pageScripts) {
  try {
    new Function(src);
  } catch (err) {
    pageOk = false;
    console.log(String(err));
  }
}
check("domain page: its inline script parses", pageOk);
check("domain page: escapes the company name", !pageHtml.includes("<script>alert(1)"));
check(
  "domain page: back link, both panels, light and dark",
  pageHtml.includes('href="/dashboard/c1"') &&
    pageHtml.includes('class="domain-panel" data-company="c1" data-app="site" data-env="production"') &&
    pageHtml.includes('data-env="preview"') &&
    pageHtml.includes("prefers-color-scheme: dark")
);
check("domain page without a preview: no preview section", !m.domainPageHTML({ company: { id: "c1", name: "A" }, app: "site", eligible: true, inactive: false, cloudflare: false, production: null, preview: null, showPreview: false }).includes('data-env="preview"'));

// ---------- The privacy page: where sign-ups come from (signup-source.ts) ----------
{
  const privacy = readFileSync(join(root, "public/privacy.html"), "utf8");
  check(
    "privacy page: says we store the referring site and landing page at sign-up, and the cookie that holds them",
    privacy.includes("one first-party cookie (op_src, 30 days) remembers the referring site") && privacy.includes("the landing page") && privacy.includes("When you sign up we store it with your account")
  );
}

// ---------- Terms and privacy: who runs it, for the MCP-only product ----------
{
  const text = (f) => readFileSync(join(root, "public", f), "utf8").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  for (const [path, file] of [["/terms", "terms.html"], ["/privacy", "privacy.html"]]) {
    const t = text(file);
    check(`${path}: run by W, KvK 64843769, both brands`, t.includes("made and run by W, a sole proprietorship in Groningen") && t.includes("KvK 64843769") && t.includes("OpenPolsia and Firmkit"));
    check(`${path}: no company AI, dashboard, credits or human advisors`, !/company AI|dashboard|credits|advisor/i.test(t), t.match(/.{0,60}(company AI|dashboard|credits|advisor).{0,60}/i)?.[0]);
    check(`${path}: last updated 6 December 2026`, t.includes("Last updated: 6 December 2026"));
  }
  const terms = text("terms.html");
  check(
    "terms: the fee brackets, fee back on refunds, live Stripe writes confirmed, liability capped at 12 months, Dutch law",
    terms.includes("20% of the first €100, 10% of the part up to €1,000, 7.5% of the part up to €10,000 and 5%") &&
      terms.includes("our fee on the refunded part goes back") &&
      terms.includes("every live Stripe request that writes") &&
      terms.includes("in the 12 months before the claim") &&
      terms.includes("Dutch law applies")
  );
  const landing = readFileSync(join(root, "public/mcp.html"), "utf8");
  check("landing page footer: the support address", (landing.match(/mailto:support@firmkit\.cc/g) || []).length === 1);
}

// ---------- The docs page: the stores ask for a documentation URL ----------
{
  const docs = readFileSync(join(root, "public/docs.html"), "utf8");
  // The real tools: mcp-tool-meta.ts, and the MCP App tools that set their
  // own title (mcp-apps.ts)
  const appSource = readFileSync(join(root, "src/mcp/mcp-apps.ts"), "utf8");
  const real = new Set([...Object.keys(m.TOOL_META), ...[...appSource.matchAll(/^\s+name: "(\w+)",$/gm)].map((x) => x[1])]);
  const table = docs.slice(docs.indexOf('id="tools"'), docs.indexOf('id="safety"'));
  const named = [...table.matchAll(/<code>(\w+)<\/code>/g)].map((x) => x[1]);
  check("docs: names only real tools", named.length > 50 && named.every((n) => real.has(n)), named.filter((n) => !real.has(n)).join(", "));
  check("docs: names every tool, stripeRead and stripeWrite too", ["stripeRead", "stripeWrite"].every((n) => real.has(n)) && [...real].every((n) => named.includes(n)), [...real].filter((n) => !named.includes(n)).join(", "));
  check("docs: no tool named twice, not the old stripeRequest", new Set(named).size === named.length && !docs.includes("stripeRequest"));
  check("docs: no image generation (generateImage left the MCP)", !docs.includes("generateImage") && !docs.includes("design assets"));
  check(
    "docs: Stripe, safety, troubleshooting and support",
    docs.includes("Read and write the company's Stripe account; live writes wait for the founder's confirmation link") &&
      docs.includes("waits for your click on a confirmation link") &&
      docs.includes("marked as untrusted") &&
      docs.includes("stay in the trash for 7 days") &&
      docs.includes('id="troubleshooting"') &&
      docs.includes('href="mailto:support@firmkit.cc"') &&
      docs.includes('href="/terms"') &&
      docs.includes('href="/privacy"') &&
      docs.includes('href="/pricing"')
  );
  check(
    "docs: how to connect in Claude, Claude Code and ChatGPT, with OpenPolsia's URL (the brand layer renames it)",
    docs.includes("Add custom connector") &&
      docs.includes("claude mcp add --transport http OpenPolsia https://openpolsia.com/mcp") &&
      docs.includes("Add custom MCP server") &&
      !/firmkit\.cc\/(mcp|docs)/.test(docs)
  );
  const ownLinks = [...docs.matchAll(/href="([^"]+)"/g)].map((x) => x[1]).filter((h) => /^https?:\/\/([a-z0-9-]+\.)*(openpolsia\.com|firmkit\.cc)(\/|$)/.test(h));
  check("docs: links to our own pages are relative", ownLinks.length === 0, ownLinks.join(", "));
  for (const f of ["public/mcp.html", "public/pricing.html", "public/terms.html", "public/privacy.html", "public/docs.html"]) {
    check(`${f}: the footer links /docs`, readFileSync(join(root, f), "utf8").includes('<a href="/docs">Docs</a>'));
  }
  check("moved screen: the footer links /docs", m.movedPageHTML({ user: "A", grants: [], notice: null }).includes('<a href="/docs">Docs</a>'));
}

// ---------- The guides: per-client pages and comparisons ----------
{
  const ONE_LINER = "The company MCP: your AI starts and runs a company with you.";
  const paths = Object.keys(m.GUIDE_PAGES);
  check(
    "guides: every client, /agents and the comparisons",
    ["/claude", "/claude-code", "/chatgpt", "/cursor", "/codex", "/gemini", "/vscode", "/agents", "/vs/polsia", "/vs/diy"].every((p) => paths.includes(p)),
    paths.join(", ")
  );
  for (const [path, html] of Object.entries(m.GUIDE_PAGES)) {
    const title = html.match(/<title>([^<]+)<\/title>/)?.[1] || "";
    const description = html.match(/<meta name="description" content="([^"]+)"/)?.[1] || "";
    check(`${path}: title, description and the one-liner`, title.includes("OpenPolsia") && description.length > 50 && description.length <= 200 && html.includes(`<p class="sub">${ONE_LINER}</p>`), `${title} | ${description}`);
    check(
      `${path}: footer links /docs and /agents; own links relative; written for OpenPolsia (brandText renames it)`,
      html.includes('<a href="/docs">Docs</a>') &&
        html.includes('<a href="/agents">Agents</a>') &&
        ![...html.matchAll(/href="([^"]+)"/g)].some((x) => /^https?:\/\/([a-z0-9-]+\.)*(openpolsia\.com|firmkit\.cc)(\/|$)/.test(x[1])) &&
        !html.includes("firmkit.cc")
    );
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
    let parses = scripts.length > 0;
    for (const js of scripts) {
      try {
        new Function(js);
      } catch {
        parses = false;
      }
    }
    check(`${path}: inline script parses`, parses);
  }
  for (const g of m.CLIENT_GUIDES) {
    const html = m.GUIDE_PAGES[g.path];
    const refs = [...html.matchAll(/openpolsia\.com(?:\/|%2F)mcp(?:\?|%3F)ref(?:=|%3D)([a-z0-9-]+)/g)].map((x) => x[1]);
    check(`${g.path}: the connector URL carries ?ref=${g.ref}, no other ref`, refs.length > 0 && refs.every((r) => r === g.ref), refs.join(", "));
  }
  check("/chatgpt: says stripeRead, stripeWrite and billing aren't there", /Not in ChatGPT: <code>stripeRead<\/code>, <code>stripeWrite<\/code> and <code>billing<\/code>/.test(m.GUIDE_PAGES["/chatgpt"]));
  const agents = m.GUIDE_PAGES["/agents"];
  check("/agents: links every client page and the comparisons", m.CLIENT_GUIDES.every((g) => agents.includes(`href="${g.path}"`)) && agents.includes('href="/vs/polsia"') && agents.includes('href="/vs/diy"'));
  const docs = readFileSync(join(root, "public/docs.html"), "utf8");
  check("docs: links every guide", paths.every((p) => docs.includes(`href="${p}"`)), paths.filter((p) => !docs.includes(`href="${p}"`)).join(", "));
  const landing = readFileSync(join(root, "public/mcp.html"), "utf8");
  check("landing page footer: /agents, /vs/polsia, /vs/diy", ['<a href="/agents">', '<a href="/vs/polsia">', '<a href="/vs/diy">'].every((a) => landing.includes(a)));
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
