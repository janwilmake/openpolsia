// Page checks (no browser needed): node scripts/check-dashboard.mjs
// Since the move to Claude (research/mcp-only.md, steps 8 and 9) the
// signed-in pages (pages/account-pages.ts) are /dashboard (the companies),
// /dashboard/:slug (one company), /account (with the connected agents and
// the personal socials; /mcp in a browser sends there), /billing and the domain pages (/dashboard/:slug/domain, where
// Connect with Cloudflare comes back), each with the menu (account-nav.ts).
// The worker's routes are in scripts/move-test.ts.
// - The signed-in pages: Add to ▾ (Claude with the landing page's own
//   link, Grok Bot's guide, all AIs), the bin's menu (Open in Claude, Open in
//   Grok Bot, Copy prompt) with the company's name and slug,
//   connected agents on /account (/start's three AIs, the address, Other
//   AIs; one row per client, more than one opens to each, Revoke and
//   Revoke all, escaped), the menu (the brand to /, Billing, the bell to
//   Approvals, one item with the picture and name that opens the email,
//   Account and Log out); a notice only from the fixed list; no
//   paragraphs of explanation; their inline scripts parse. A company's
//   row on /dashboard: one list A to Z by what each entry shows, escaped:
//   an app without an own domain by its name (to its apps-domain address;
//   only a preview: dim, to its preview link); with one (www and the bare
//   one as one) by the domain (pending: dim, to where the app runs); with
//   more by its name and a domain count that lists them on hover; every
//   app an entry (none hidden by name or for redirecting); a repo of an app (by folder,
//   else by name, the company's slug the website's) as a small icon after
//   it, one without as its own entry; nothing twice; the parked domains
//   dim with when they renew or end. Its page: the cards,
//   the arrow to where an app runs only for a domain not live yet. Its
//   people as a small stack of
//   pictures (only Google's, no referrer, lazy; else the initial) when it
//   has more than one; the signed-in person's picture in the menu. A
//   company under another (company-tree.ts): its row indented a step per
//   level (d1 to d3, a └ to its parent, less on a phone), its content as
//   at the top; its page has no "Under" select (Claude sets the placement).
//   One with others under it: an arrow, its totals over every level, and
//   the script that closes it (stored, missing and broken state).
// - The domain page (domain-page.ts) and its panel renderer
//   (renderDomainPanel, domain-panel.ts): short steps with one record table
//   (www and the bare domain together), Connect with Cloudflare, the "Try
//   again" notices; DNS text and Cloudflare's words are escaped; its inline
//   script parses. The dashboard's cards, the AI way in one line, other
//   addresses as rows, renewals of domains bought here, record cells
//   labelled for a phone, a pending address's actions as one row of buttons.
// - The docs page (/docs, public/docs.html): short; connect, links to
//   /capabilities, /security and /agents, support, the anchors other places
//   link to, relative links to our own pages; every public page's footer
//   links it. Terms, privacy, security, DPA and docs in the site's look
//   (info-pages.ts) keep their text, ids, title and meta as written.
// - The guides (pages/guides.ts): a page per AI client (clients.ts), per
//   capability (capabilities.ts), /agents and the comparisons. Each with its
//   own title and description, canonical and og: tags, JSON-LD (FAQ the
//   same as on the page), only real tool names on its cards, own links
//   relative. A client page: its hero, 3 steps, 4 to 6 use cases, what
//   works, the not-affiliated line, its own clean ?ref on every connector
//   URL. /social lists every network with its status. The sitemap lists
//   every page. /docs, /agents and the landing page's footer link them.
//   (Served on both brands, robots.txt and sitemap.xml too: the sites check.)
// - /works-with (works-with.ts): a row per gap with a companion MCP server,
//   each linked with its Official and Beta tags, one CTA; every guide's
//   footer and the docs link it, the landing page doesn't.
import { build } from "esbuild";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, readdirSync } from "node:fs";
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
    `export { dashboardHTML, accountPageHTML, companyPageHTML, movedNotice, ADD_TO_CLAUDE_URL } from ${JSON.stringify(join(root, "src/platform/pages/account-pages.ts"))};`,
    `export { TOOL_META } from ${JSON.stringify(join(root, "src/mcp/mcp-tool-meta.ts"))};`,
    `export { GUIDE_PAGES, GUIDE_REDIRECTS, REMOVED_FOR_PAGES, CLIENT_GUIDES, CAPABILITIES, SITE_PATHS, sitemapXml, robotsTxt, llmsTxt } from ${JSON.stringify(join(root, "src/platform/pages/guides.ts"))};`,
    `export { landingHTML, alsoWorksIn } from ${JSON.stringify(join(root, "src/platform/pages/landing.ts"))};`,
    `export { SEO_HOME, SITE_INDEXNOW_KEY, SITE_INDEXNOW_PATH, homeUrl, sitePage } from ${JSON.stringify(join(root, "src/platform/site-seo.ts"))};`,
    `export { default as mcpPageHTML } from ${JSON.stringify(join(root, "public/mcp.html"))};`,
    `export { default as pricingPageHTML } from ${JSON.stringify(join(root, "public/pricing.html"))};`,
    `export { default as docsPageHTML } from ${JSON.stringify(join(root, "public/docs.html"))};`,
    `export { brandOfHost, brandText } from ${JSON.stringify(join(root, "src/platform/brand.ts"))};`,
    `export { inSiteLook, INFO_PAGES } from ${JSON.stringify(join(root, "src/platform/pages/info-pages.ts"))};`,
    `export { withSiteChrome, SITE_HEADER_MARKER, SITE_FOOTER_MARKER } from ${JSON.stringify(join(root, "src/platform/pages/site-chrome.ts"))};`,
    `export { COMPANIONS, GAPS, gapsWithCompanions } from ${JSON.stringify(join(root, "src/platform/business-fit.ts"))};`
  ].join("\n")
);
await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "neutral", external: ["*/late-part"], outfile: join(dir, "out.mjs"), logLevel: "error", loader: { ".html": "text", ".md": "text", ".png": "binary", ".webp": "binary", ".wasm": "binary" } });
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
/** A page without the site's header and footer (site-chrome.ts; the
 *  footer's star script with it): what the page itself shows */
const ownPart = (html) => html.replace(/<header class="sh[\s\S]*?<\/header>/, "").replace(/<footer class="sf[\s\S]*?<\/footer>(<script>[\s\S]*?<\/script>)?/, "");

// ---------- The signed-in pages (/dashboard, a company, /account) ----------
{
  const grants = [
    { id: "g1", client: 'Claude <img src=x onerror="alert(1)">', createdAt: "2026-12-01T00:00:00Z", lastUsedAt: "2026-12-05T10:00:00Z" },
    { id: 'g"2', client: "Cursor", createdAt: "2026-12-01T00:00:00Z", lastUsedAt: null }
  ];
  const company = {
    id: "c1", name: "Acme <b>", slug: "acme", role: "owner", appsHost: "acme.openpolsia.app", address: "acme@openpolsia.app",
    domains: [
      { hostname: "www.acme.test", app: "site", env: "production", live: true, alias: "acme.test", runsAt: null },
      { hostname: "crm.acme.test", app: "crm", env: "production", live: true, alias: null, runsAt: null },
      { hostname: "hub.one.test", app: "hub", env: "production", live: true, alias: null, runsAt: null },
      { hostname: "www.hub.two.test", app: "hub", env: "production", live: true, alias: null, runsAt: null },
      { hostname: "hub.two.test", app: "hub", env: "production", live: true, alias: null, runsAt: null },
      { hostname: "hub.three.test", app: "hub", env: "production", live: false, alias: null, runsAt: "https://hub--acme.openpolsia.app" },
      { hostname: "shop.acme.test", app: "shop", env: "production", live: false, alias: null, runsAt: "https://shop--acme.openpolsia.app" },
      { hostname: "beta.acme.test", app: "site", env: "preview", live: false, alias: null, runsAt: null }
    ],
    parked: [{ domain: "acme-old.test", ends: "2027-03-01", renews: true }, { domain: "acme<x>.test", ends: "2027-05-02", renews: false }, { domain: "acme-new.test", ends: null, renews: false }],
    people: [
      { name: "Ada Owner", email: "ada@example.com", image: "https://lh3.googleusercontent.com/a/fake-ada=s96-c" },
      { name: 'Bo "<b>"', email: "bo@example.com", image: "https://evil.example/bo.png" },
      { name: "", email: "cy@example.com", image: null }
    ],
    repos: [
      { name: "booking", url: "https://openpolsia.com/repo/acme/booking", app: null },
      { name: "crm-code", url: "https://openpolsia.com/repo/acme/crm-code", app: "crm" },
      { name: "web", url: "https://openpolsia.com/repo/acme/web", app: "site" },
      { name: "gone-code", url: "https://openpolsia.com/repo/acme/gone-code", app: "gone" },
      { name: 'x"<y>', url: 'https://openpolsia.com/repo/acme/x"<y>', app: null }
    ],
    apps: [
      { name: "crm", url: "https://crm.acme.test", home: "https://crm--acme.openpolsia.app", live: true },
      { name: "draft", url: "/dashboard/app/c1/draft/preview", home: "/dashboard/app/c1/draft/preview", live: false },
      { name: "hub", url: "https://hub.one.test", home: "https://hub--acme.openpolsia.app", live: true },
      { name: "pipeline", url: "https://pipeline--acme.openpolsia.app", home: "https://pipeline--acme.openpolsia.app", live: true },
      { name: "shop", url: "https://shop--acme.openpolsia.app", home: "https://shop--acme.openpolsia.app", live: true },
      { name: 'a"<b>', url: 'https://a"<b>--acme.openpolsia.app', home: 'https://a"<b>--acme.openpolsia.app', live: true }
    ],
    site: { name: "site", url: "https://acme.openpolsia.app", home: "https://acme.openpolsia.app", live: true, redirect: false }
  };
  const email = "ada<b>@example.com";
  const html = m.dashboardHTML({ email, companies: [company], notice: m.movedNotice(new URLSearchParams("billing=success")) });
  const agents = m.accountPageHTML({ email, grants });
  const pages = [html, agents, m.accountPageHTML({ email }), m.companyPageHTML({ email, company })];
  {
    // Approvals is in the menu of every signed-in page, with how many wait (0 too)
    const sales = (approvals) => m.domainSalesPageHTML({ company: { id: "c1", name: "Acme", slug: "acme" }, regs: [], email, approvals });
    const all = (n) => [m.dashboardHTML({ email, companies: [company], approvals: n }), m.accountPageHTML({ email, grants, approvals: n }), m.companyPageHTML({ email, company, approvals: n }), ...(m.domainSalesPageHTML ? [sales(n)] : [])];
    check(
      "menu: the bell to Approvals on every signed-in page, its number only when some wait, said in words",
      all(0).every((h) => /<a class="opn-bell" href="\/approvals" aria-label="Approvals, 0 waiting" title="Approvals"><svg[^>]*>[\s\S]*?<\/svg><\/a>/.test(h)) &&
        all(3).every((h) => /<a class="opn-bell" href="\/approvals" aria-label="Approvals, 3 waiting" title="Approvals"><svg[^>]*>[\s\S]*?<\/svg><span class="opn-n" aria-hidden="true">3<\/span><\/a>/.test(h)) &&
        all(0).every((h) => !h.includes(">Approvals"))
    );
  }
  check(
    "dashboard: Add to ▾, a menu: Claude (new tab), Grok Bot's guide, every AI; with no company Get started",
    html.includes(`<details class="rt"><summary class="cta">Add to<svg`) &&
      html.includes(`<div class="menu"><a class="it" href="${m.ADD_TO_CLAUDE_URL.replace(/&/g, "&amp;")}" target="_blank" rel="noopener">Claude</a><a class="it" href="/grok-bot">Grok Bot</a><a class="it" href="/agents">Other</a></div></details>`) &&
      !html.includes("Add to Claude") &&
      m.dashboardHTML({ email, companies: [] }).includes('href="/start">Get started</a>')
  );
  {
    // Their own social accounts (pages/personal-socials.ts)
    const acc = (who, o = {}) => ({ key: "k1", who, url: "https://x.com/ann", again: false, posted: [], ...o });
    const socials = (accounts) => [{ network: "linkedin", label: "LinkedIn", connectable: true, accounts: [] }, { network: "x", label: "X", connectable: true, accounts }];
    const at = (accounts, more = {}) => m.accountPageHTML({ email, grants, socials: socials(accounts), ...more });
    const posted = [{ company: "Acme <b>", posts: [{ url: "https://x.com/i/status/1", words: "Hi <i>all</i>", on: "2026-12-18", asked: "bob@example.com", approved: "ann@example.com" }, { url: "javascript:alert(1)", words: null, on: "2026-12-17", asked: null, approved: null }] }];
    const on = at([acc("@ann", { posted }), acc("@two", { key: "k2" })]);
    check(
      "account: personal socials right after Connected agents, also with none; each network a button with a name; nothing without its data; none on the dashboard",
      [at([])].every((h) => h.indexOf('id="socials"') > h.indexOf('id="agents"') && h.indexOf('id="socials"') < h.indexOf("<h2>About you</h2>") && h.includes('value="linkedin" aria-label="Connect LinkedIn"') && h.includes('value="x" aria-label="Connect X"')) &&
        !html.includes('id="socials"') &&
        !m.dashboardHTML({ email, companies: [company], socials: socials([]) }).includes('id="socials"') &&
        !m.accountPageHTML({ email, socials: [] }).includes('id="socials"')
    );
    check(
      "account: a connected one says so in words, opens its accounts, each post by its first words, its date and people under it, all escaped; only https links",
      on.includes('popovertarget="soc-x" aria-label="X: @ann, @two, connected"') &&
        on.includes('<b>Acme &lt;b&gt;</b><span class="po"><a href="https://x.com/i/status/1" target="_blank" rel="noopener">Hi &lt;i&gt;all&lt;/i&gt;</a></span><small>2026-12-18, bob@example.com, approved by ann@example.com</small><span class="po">Post</span><small>2026-12-17</small>') &&
        !on.includes("javascript:alert") &&
        (on.match(/name="key" value="k[12]">Disconnect</g) || []).length === 2 &&
        on.includes(">Add another</button>")
    );
    const again = at([acc("@ann", { again: true })]);
    check("account: an account to sign in again says Reconnect on its icon", again.includes('class="si on again"') && again.includes("<span>Reconnect</span>") && again.includes('aria-label="X: @ann, reconnect"'));
    const css = at([]).match(/<style>([\s\S]*?)<\/style>/)[1];
    check("account: the icons are 44px to tap, in colour on hover and keyboard focus, and have a dark look", /\.si\{[^}]*min-width:44px;height:44px/.test(css) && /\.si:focus-visible\{color:var\(--k\)\}/.test(css) && /\(hover:hover\)\{\.si:hover\{color/.test(css) && /prefers-color-scheme:dark\)\{\.si\{--k/.test(css));
    check("account: no link card to them, the section itself; nothing links /dashboard#socials", !on.includes('href="/dashboard#socials"') && !html.includes('href="/dashboard#socials"'));
  }
  {
    const sw = (on) => m.accountPageHTML({ email, confirmInChat: on }).match(/<label class="sw"><input[^>]*>[^<]*<\/label>/)?.[0] ?? "";
    check(
      "account: one switch, Confirm in the chat, off unless it is on, with the risk in one line",
      sw("the line").includes(" checked") && !sw(null).includes(" checked") && !sw(undefined).includes(" checked") && sw(null).endsWith(">Confirm in the chat</label>") && m.accountPageHTML({ email }).includes("At your own risk")
    );
  }
  {
    const claude = { ref: "claude", name: "Claude", host: "" };
    const odd = { ref: null, name: 'Bot"><img src=x>', host: "bot.example" };
    const on = (clients, companies = [company]) => m.dashboardHTML({ email, companies, routines: { clients, lang: "en", phone: false } });
    check(
      "dashboard: Turn on daily ideas next to Add to ▾, in the head; not without a company",
      on([claude]).includes('href="https://claude.ai/new?q=') && on([claude]).indexOf("Turn on daily ideas<") < on([claude]).indexOf("Add to<svg") &&
        on([]).includes('href="/start/ai">Turn on daily ideas</a>') && !on([claude], []).includes("Turn on daily ideas") && !html.includes("Turn on daily ideas")
    );
    const menu = on([claude, odd]);
    check("dashboard: an AI that names itself is text in the menu, without a link", menu.includes("Bot&quot;&gt;&lt;img") && !menu.includes("<img src=x") && !/href="[^"]*bot\.example/.test(menu));
  }
  check("dashboard: the company's name escaped, its live domain a link", html.includes("Acme &lt;b&gt;") && !html.includes("Acme <b>") && html.includes('href="https://www.acme.test"'));
  const companyHtml = m.companyPageHTML({ email, company });
  const mailRow = m.companyPageHTML({ email, company, mail: "12 sent · replies unknown" });
  check("company page: one row with its email's numbers, only when something was sent", mailRow.includes('<li><span class="name">Email, 30 days</span><span class="end mail">12 sent · replies unknown</span></li>') && !companyHtml.includes("Email, 30 days"));
  {
    // Its email also to the owner's own mailbox (owner-mail.ts): a switch under the address, for the owner
    const fwd = (on) => m.companyPageHTML({ email, company, forward: { on, to: 'ada"<b>@example.com' } });
    check(
      "company page: the switch that forwards its email to the owner's address, under the address, escaped, with its script; none without it",
      fwd(true).includes('<li><label class="sw fwd"><input type="checkbox" role="switch" data-company="c1" checked onchange="ownerMail(this)"><span>Forward to ada&quot;&lt;b&gt;@example.com</span></label></li>') &&
        fwd(false).includes('data-company="c1" onchange="ownerMail(this)"') &&
        fwd(true).includes("function ownerMail(box)") &&
        !companyHtml.includes("ownerMail")
    );
    // ... and no switch for the emails about its sign-ups: there are none (signup-mail.ts, 24 Dec)
    check("company page: no switch for emails about sign-ups", !fwd(true).includes("about sign-ups") && !fwd(true).includes("signup-mail") && fwd(true).includes("'/owner-mail'"));
    // "Show revenue publicly" (revenue-public.ts): the owner's switch with the text to agree to; others only the link while on
    const rev = (on, owner, status) => m.companyPageHTML({ email, company, revenue: { on, owner, url: "https://openpolsia.com/revenue/acme", confirm: 'Anyone "sees" <it>', label: "Show revenue publicly", ...(status ? { status } : {}) } });
    check(
      "company page: the owner's switch to show revenue publicly, the text to agree to escaped, its script; the link only while on; a member: only the link; none without it",
      rev(false, true).includes('<li><label class="sw fwd"><input type="checkbox" role="switch" data-company="c1" data-confirm="Anyone &quot;sees&quot; &lt;it&gt;" onchange="revenuePublic(this)"><span>Show revenue publicly</span></label></li>') &&
        rev(false, true).includes("function revenuePublic(box)") &&
        !rev(false, true).includes("openpolsia.com/revenue/acme</a>") &&
        rev(true, true).includes("openpolsia.com/revenue/acme</a>") &&
        !rev(true, false).includes("revenuePublic") &&
        rev(true, false).includes("openpolsia.com/revenue/acme</a>") &&
        rev(true, true, "Couldn't be <computed>.").includes(`<li><span class="name muted">Couldn't be &lt;computed&gt;.</span></li>`) &&
        !rev(false, true, "Couldn't be computed.").includes("computed") &&
        !companyHtml.includes('id="revenue"')
    );
    // Agents buying in other apps: one per person on /account (agent-mandate.ts), no switch on any company page
    const ab = (v) => m.accountPageHTML({ email, approvals: 0, agentsBuying: v });
    check(
      "account page: Agents buying as a card: the line with its amount, the slider €20 to €1,000, Allow when off, Turn off and saving on release when on, this month per company escaped; none without it; the company page has no Money card",
      (() => {
        const on = ab({ monthMaxCents: 2500, card: "visa 4242", covered: true, spent: [{ name: "Acme <b>", eurCents: 500 }] });
        const off = ab({ monthMaxCents: null, card: "visa 4242", covered: false, spent: [] });
        return (
          on.includes('up to €<b id="ab-eur">25</b> a month in all.') &&
          on.includes('type="range" min="20" max="1000" step="5" value="25"') &&
          on.includes('onchange="abSave(this)"') &&
          on.includes("Turn off") &&
          on.includes("This month: Acme &lt;b&gt; €5") &&
          off.includes('<button type="submit">Allow</button>') &&
          !off.includes('onchange="abSave(this)"') &&
          !off.includes("Turn off")
        );
      })() &&
        !m.accountPageHTML({ email, approvals: 0 }).includes('id="agents-buying"') &&
        ["owner", "admin", "member"].every((role) => !m.companyPageHTML({ email, company: { ...company, role } }).includes('id="money"')) &&
        !companyHtml.includes("agentpay")
    );
  }
  check(
    "dashboard: the owner's row ends with the bin's menu (Open in Claude, Open in Grok Bot, Copy prompt) asking to delete it by name and slug, escaped; none for an admin or a member; no delete page",
    /<\/span><details class="rt bin"><summary title="Delete Acme &lt;b&gt;[^"<]*" aria-label="Delete Acme &lt;b&gt;[^"<]*"><svg[^>]*>.*?<\/svg><\/summary><div class="menu"><a class="it" href="https:\/\/claude\.ai\/new\?q=Delete%20my%20company%20Acme%20%3Cb%3E[^"]*%20\(acme\)\."[^>]*>Open in Claude<\/a><a class="it" href="https:\/\/cursor\.com\/grok-bot\/link\/v1\/prompt\?text=Delete%20my%20company%20Acme%20%3Cb%3E[^"]*%20\(acme\)\."[^>]*>Open in Grok Bot<\/a><button type="button" class="it" data-copy="Delete my company Acme &lt;b&gt;[^"<]* \(acme\)\." data-ai="your AI">Copy prompt<\/button><\/div><\/details><\/li>/.test(html) &&
      !html.includes("/delete") &&
      ["admin", "member"].every((role) => !m.dashboardHTML({ email, companies: [{ ...company, role }] }).includes('class="rt bin"'))
  );
  const row = html.slice(html.indexOf('<span class="doms">'), html.indexOf("</li>", html.indexOf('<span class="doms">')));
  const T = ' target="_blank" rel="noopener"';
  const at = (s) => row.indexOf(s);
  {
    // Its files (files-repo.ts): a small icon with the count, to /repo/<slug>/files; none or not read: nothing
    const filesRow = (files) => m.dashboardHTML({ email, companies: [{ ...company, files }] });
    const url = "https://firmkit.ai/repo/acme/files";
    const one = filesRow({ n: 1234, url });
    check(
      "dashboard: a company's files as a small icon with their count, to their page in a new tab; none or not read: not shown",
      one.includes(`<span class="soc"><a href="${url}"${T} title="1,234 files"><svg`) &&
        one.includes("</svg>1,234</a>") &&
        filesRow({ n: 1, url }).includes('title="1 file"') &&
        !filesRow({ n: 0, url }).includes(url) &&
        !filesRow({ n: null, url }).includes(url) &&
        !html.includes("/repo/acme/files")
    );
  }
  check(
    "dashboard: an app without an own domain by its name, to its apps-domain address; the website's to the company's",
    row.includes(`<span><a href="https://pipeline--acme.openpolsia.app"${T}>pipeline</a></span>`) &&
      m.dashboardHTML({ email, companies: [{ ...company, domains: [] }] }).includes(`<span><a href="https://acme.openpolsia.app"${T}>site</a><a class="ri"`)
  );
  check(
    "dashboard: an app with one own domain shows the domain (no name), to its live address",
    row.includes(`<span><a href="https://crm.acme.test"${T}>crm.acme.test</a><a class="ri"`) && !row.includes(">crm</a>")
  );
  check(
    "dashboard: www and the bare domain of one app (an alias, or two rows): one entry, the bare domain, to the live address",
    row.includes(`<span><a href="https://www.acme.test"${T}>acme.test</a><a class="ri" href="https://openpolsia.com/repo/acme/web"`) && !row.includes(">www.acme.test<") && !row.includes(">site</a>")
  );
  check(
    "dashboard: an app with several domains: its name (to its first live one) and a count that lists them on hover (www and bare as one; pending dim)",
    row.includes(
      `<span><a href="https://hub.one.test"${T}>hub</a><span class="dn" tabindex="0" aria-label="3 domains"><svg`
    ) &&
      row.includes(
        `</svg>3<span class="pop"><a href="https://hub.one.test"${T}>hub.one.test</a><a class="dim" title="Pending" href="https://hub--acme.openpolsia.app"${T}>hub.three.test</a><a href="https://hub.two.test"${T}>hub.two.test</a></span></span></span>`
      ) &&
      !row.includes("www.hub.two.test") &&
      /\.dn:hover \.pop,\.dn:focus-within \.pop\{display:grid\}/.test(html)
  );
  check(
    "dashboard: a pending domain (the app's only one): dim, to where the app runs meanwhile; a preview address: not listed",
    row.includes(`<span><a class="dim" title="Pending" href="https://shop--acme.openpolsia.app"${T}>shop.acme.test</a></span>`) && !row.includes(">shop</a>") && !html.includes("beta.acme.test")
  );
  check(
    "dashboard: an app with only a preview: its name, dim, to its preview link (ours, same tab)",
    row.includes('<span><a class="dim" title="Preview" href="/dashboard/app/c1/draft/preview">draft</a></span>')
  );
  check(
    "dashboard: parked domains dim (to the domains bought here for the owner, the company's page for a member), with renews or ends, escaped",
    row.includes('<span><a class="dim" href="/dashboard/acme/domains" title="Parked">acme-old.test</a> <span class="to">renews 2027-03-01</span></span>') &&
      row.includes('title="Parked">acme&lt;x&gt;.test</a> <span class="to">ends 2027-05-02</span>') &&
      row.includes('title="Parked">acme-new.test</a></span>') &&
      !html.includes("acme<x>") &&
      m.dashboardHTML({ email, companies: [{ ...company, role: "member" }] }).includes('<a class="dim" href="/dashboard/acme" title="Parked">acme-old.test</a>') &&
      companyHtml.includes('<li><span class="name">acme-old.test</span><span class="end">parked · renews 2027-03-01</span></li>') &&
      companyHtml.includes('<li><span class="name">acme-new.test</span><span class="end">parked</span></li>')
  );
  check(
    "dashboard: a repo of an app: a small icon after it (to the repo's page); one without an app, or of an app not shown: its own entry with the icon, escaped",
    row.includes(`<a class="ri" href="https://openpolsia.com/repo/acme/crm-code"${T} title="crm-code" aria-label="Repo crm-code"><svg`) &&
      !row.includes(">crm-code</a>") &&
      row.includes(`<span class="rp"><svg`) &&
      row.includes(`</svg><a href="https://openpolsia.com/repo/acme/booking"${T}>booking</a></span>`) &&
      row.includes(`>gone-code</a></span>`) &&
      row.includes(">x&quot;&lt;y&gt;</a>") && !html.includes('x"<y>')
  );
  check(
    "dashboard: one list A to Z by what each entry shows",
    [">a&quot;&lt;b&gt;</a>", ">acme-new.test<", ">acme-old.test<", ">acme.test<", ">acme&lt;x&gt;.test<", ">booking<", ">crm.acme.test<", ">draft<", ">gone-code<", ">hub<", ">pipeline<", ">shop.acme.test<", ">x&quot;&lt;y&gt;<"].every(
      (s, i, all) => at(s) >= 0 && (i === 0 || at(all[i - 1]) < at(s))
    ) && !html.includes('a"<b>'),
    row
  );
  // Two sites, each on x and www.x of the same app (www main for one); a
  // redirect app on an old domain; the repos named after an app and after
  // the company, linked to none by folder
  const dom = (hostname, app, o = {}) => ({ hostname, app, env: "production", live: true, alias: null, runsAt: null, ...o });
  const app = (name, o = {}) => ({ name, url: `https://${name}--cotwo.openpolsia.app`, home: `https://${name}--cotwo.openpolsia.app`, live: true, ...o });
  const two = {
    ...company, id: "c2", name: "Co Two", slug: "cotwo", appsHost: "cotwo.openpolsia.app", parked: [], people: [], site: app("site", { url: "https://cotwo.openpolsia.app", home: "https://cotwo.openpolsia.app" }),
    domains: [dom("shopper.test", "shopper", { main: true }), dom("www.shopper.test", "shopper"), dom("cotwo.test", "site"), dom("www.cotwo.test", "site", { main: true })],
    apps: [app("shopper")],
    repos: [{ name: "shopper", url: "https://openpolsia.com/repo/cotwo/shopper", app: null }, { name: "cotwo", url: "https://openpolsia.com/repo/cotwo/cotwo", app: null }]
  };
  const rowOf = (co) => {
    const h = m.dashboardHTML({ email, companies: [co] });
    return h.slice(h.indexOf('<span class="doms">'), h.indexOf("</li>", h.indexOf('<span class="doms">')));
  };
  const twoRow = rowOf(two);
  const icon = (name) => `<a class="ri" href="https://openpolsia.com/repo/cotwo/${name}"${T} title="${name}" aria-label="Repo ${name}"><svg`;
  check(
    "dashboard: x and www.x on one app: one entry, x, to the main address; repos named after an app or the company go with it as icons: two entries",
    twoRow.startsWith(`<span class="doms"><span><a href="https://www.cotwo.test"${T}>cotwo.test</a>${icon("cotwo")}`) &&
      twoRow.includes(`</svg></a></span><span><a href="https://shopper.test"${T}>shopper.test</a>${icon("shopper")}`) &&
      (twoRow.match(/<span>/g) || []).length === 2 &&
      !/>www|>shopper<|>cotwo</.test(twoRow),
    twoRow
  );
  check(
    "dashboard: under another company (an indented row) the same two entries",
    (() => {
      const h = m.dashboardHTML({ email, companies: [{ ...company, slug: "acme" }, { ...two, depth: 1 }] });
      const li = h.slice(h.indexOf('<li class="d1">'), h.indexOf("</li>", h.indexOf('<li class="d1">')));
      return li.includes(">Co Two</a>") && li.includes(`>cotwo.test</a>${icon("cotwo")}`) && li.includes(`>shopper.test</a>${icon("shopper")}`) && (li.match(/<span>/g) || []).length === 2;
    })()
  );
  const own = rowOf({
    ...two,
    domains: [...two.domains, dom("old-shopper.test", "old"), dom("www.other.test", "www-other"), dom("other.test", "other")],
    apps: [app("shopper"), app("old"), app("gone"), app("www-other"), app("other")]
  });
  check(
    "dashboard: every app has an entry, none hidden by its name or because it redirects: a www app on www.x of another app's x, a redirect app",
    own.includes(`<span><a href="https://old-shopper.test"${T}>old-shopper.test</a></span>`) &&
      own.includes(`<span><a href="https://other.test"${T}>other.test</a></span>`) &&
      own.includes(`<span><a href="https://www.other.test"${T}>www.other.test</a></span>`) &&
      own.includes(`<span><a href="https://gone--cotwo.openpolsia.app"${T}>gone</a></span>`) &&
      (own.match(/<span>/g) || []).length === 6,
    own
  );
  check(
    "dashboard: nothing twice: a repo named like an entry goes with it; a repo of an app by its folder",
    (() => {
      const r = rowOf({ ...two, repos: [...two.repos, { name: "shopper.test", url: "https://openpolsia.com/repo/cotwo/shopper.test", app: null }, { name: "w", url: "https://openpolsia.com/repo/cotwo/w", app: "shopper" }] });
      return (r.match(/<span>/g) || []).length === 2 && r.includes(icon("shopper.test")) && r.includes(`${icon("cotwo")}`) && r.includes(icon("w")) && !r.includes(">shopper.test</a></span><span class=\"rp\">");
    })()
  );
  check(
    "company page: a pending domain with the address its app runs at (a link, no https:// shown); a live one without the arrow; a pending preview without one",
    companyHtml.includes('<span class="name">shop.acme.test</span><span class="runs">→ <a href="https://shop--acme.openpolsia.app" target="_blank" rel="noopener">shop--acme.openpolsia.app</a></span><span class="end">') &&
      companyHtml.includes('<span class="name"><a href="https://crm.acme.test" target="_blank" rel="noopener">crm.acme.test</a></span><span class="end">') &&
      !m
        .companyPageHTML({ email, company: { ...company, domains: [{ hostname: "live.acme.test", app: "site", env: "production", live: true, alias: null, runsAt: "https://acme.openpolsia.app" }] } })
        .includes('class="runs"') &&
      companyHtml.includes('<span class="name">beta.acme.test</span><span class="end">')
  );
  check(
    "company page: the repos, each to its page (/repo/<slug>/<repo>), escaped; none: no card",
    companyHtml.includes('<h2>Repos</h2>') && companyHtml.includes('>openpolsia.com/repo/acme/booking</a>') && !companyHtml.includes('x"<y>') &&
      !m.companyPageHTML({ email, company: { ...company, repos: [] } }).includes("<h2>Repos</h2>")
  );
  check(
    "company page: the apps, each to its live address in a new tab (only a preview: to its preview link), escaped; none: no card",
    companyHtml.includes('<h2>Apps</h2><ul class="rows"><li><a class="name" href="https://crm.acme.test" target="_blank" rel="noopener">crm</a><span class="end">crm.acme.test</span></li>') &&
      companyHtml.includes('<li><a class="name" href="/dashboard/app/c1/draft/preview">draft</a><span class="end">preview</span></li>') &&
      companyHtml.includes('<li><a class="name" href="https://pipeline--acme.openpolsia.app" target="_blank" rel="noopener">pipeline</a><span class="end">pipeline--acme.openpolsia.app</span></li>') &&
      !companyHtml.includes('a"<b>') &&
      m.companyPageHTML({ email, company: { ...company, role: "member" } }).includes(">pipeline</a>") &&
      !m.companyPageHTML({ email, company: { ...company, apps: [] } }).includes("<h2>Apps</h2>")
  );
  // The website only once deployed (overview.ts site: null until then,
  // its address says "Not live yet"; not indexed yet: live)
  const bare = { ...company, domains: [], parked: [], repos: [], apps: [], site: null };
  check(
    "dashboard: no website deployed: no website entry and no website address on its page",
    !m.dashboardHTML({ email, companies: [bare] }).includes("acme.openpolsia.app") && !m.companyPageHTML({ email, company: bare }).includes(">website<") && companyHtml.includes(">website<")
  );
  check(
    "dashboard: no website deployed: a domain on it dim (No live app), the website's repo its own entry",
    (() => {
      const r = rowOf({ ...bare, domains: [dom("bare.test", "site")], repos: [{ name: "site", url: "https://openpolsia.com/repo/acme/site", app: "site" }] });
      return r.includes('<a class="dim" href="/dashboard/acme" title="No live app">bare.test</a>') && r.includes(`<span class="rp">`) && r.includes(">site</a>");
    })()
  );
  check(
    "dashboard: a static website live on its own domain: the domain links to it, with its repo",
    (() => {
      const r = rowOf({ ...bare, slug: "ryf", appsHost: "ryf.openpolsia.app", domains: [dom("runyourfirm.test", "site")], repos: [{ name: "site", url: "https://openpolsia.com/repo/ryf/site", app: "site" }], site: { name: "site", url: "https://ryf.openpolsia.app", home: "https://ryf.openpolsia.app", live: true, redirect: false } });
      return r.startsWith(`<span class="doms"><span><a href="https://runyourfirm.test"${T}>runyourfirm.test</a><a class="ri" href="https://openpolsia.com/repo/ryf/site"`) && !r.includes("No live app") && (r.match(/<span>/g) || []).length === 1;
    })()
  );
  check(
    "dashboard: a website with only a preview: dim, to its preview; no website address on its page",
    (() => {
      const pv = { ...bare, site: { name: "site", url: "/dashboard/app/c1/site/preview", home: "/dashboard/app/c1/site/preview", live: false, redirect: false } };
      return rowOf(pv).includes('<a class="dim" title="Preview" href="/dashboard/app/c1/site/preview">site</a>') && !m.companyPageHTML({ email, company: pv }).includes(">website<");
    })()
  );
  const many = { ...company, people: Array.from({ length: 8 }, (_, k) => ({ name: `P${k}`, email: `p${k}@example.com`, image: null })) };
  check(
    "dashboard: a company's people as a stack (Google's pictures only, no referrer, lazy, sized; else the initial; name and email in the title, escaped), +N past 5; none for one person",
    html.includes('<span class="ppl"><img class="av" src="https://lh3.googleusercontent.com/a/fake-ada=s96-c" alt="Ada Owner" title="Ada Owner &lt;ada@example.com&gt;" width="22" height="22" referrerpolicy="no-referrer" loading="lazy">') &&
      html.includes('<span class="av" title="Bo &quot;&lt;b&gt;&quot; &lt;bo@example.com&gt;" role="img" aria-label="Bo &quot;&lt;b&gt;&quot;">B</span>') &&
      html.includes('<span class="av" title="cy@example.com" role="img" aria-label="cy@example.com">c</span></span>') &&
      !html.includes("evil.example") &&
      (m.dashboardHTML({ email, companies: [many] }).match(/class="av"/g) || []).length === 5 + 1 &&
      m.dashboardHTML({ email, companies: [many] }).includes('<span class="more">+3</span>') &&
      !m.dashboardHTML({ email, companies: [{ ...company, people: company.people.slice(0, 1) }] }).includes('class="ppl"')
  );
  check(
    "menu: one item, the signed-in person's picture (else the initial) and name (else the email)",
    m.dashboardHTML({ email: "ada@example.com", me: { name: "Ada", image: "https://lh3.googleusercontent.com/a/fake-ada=s96-c" }, companies: [] }).includes('<details class="opn-u"><summary><img class="av" src="https://lh3.googleusercontent.com/a/fake-ada=s96-c" alt="Ada"') &&
      m.dashboardHTML({ email: "ada@example.com", me: { name: "Ada", image: null }, companies: [] }).includes('aria-label="Ada">A</span><span>Ada</span></summary>') &&
      m.accountPageHTML({ email: "ada@example.com" }).includes('<details class="opn-u"><summary><span class="av" title="ada@example.com" role="img" aria-label="ada@example.com">a</span><span>ada@example.com</span></summary>')
  );
  {
    // A tree: depths 0 to 3 (a 4th level shows at 3), names escaped
    // (each linked by its slug: company-path.ts)
    const at = (id, name, depth) => ({ ...company, id, slug: id, name, depth, people: [] });
    const treeHtml = m.dashboardHTML({ email, companies: [at("t0", "Top <i>", 0), at("t1", "Child", 1), at("t2", 'Grand"child', 2), at("t3", "Great", 3), at("t4", "Deeper", 4), at("t5", "Next top", undefined)] });
    const rows = [...treeHtml.matchAll(/<li(?: class="(d\d)")?>(?:<button type="button" class="tg".*?<\/button>)?<span class="co"><a class="name" href="\/dashboard\/(t\d)">([^<]*)<\/a>/g)].map((r) => `${r[2]}:${r[1] || "d0"}:${r[3]}`);
    check(
      "dashboard tree: a row per level indented (d1 to d3, deeper shown at d3), names escaped, each row's list as at the top",
      JSON.stringify(rows) === JSON.stringify(["t0:d0:Top &lt;i&gt;", "t1:d1:Child", "t2:d2:Grand&quot;child", "t3:d3:Great", "t4:d3:Deeper", "t5:d0:Next top"]) &&
        !treeHtml.includes("Top <i>") &&
        (treeHtml.match(/<span class="doms">/g) || []).length === 6 &&
        (treeHtml.match(/>pipeline<\/a>/g) || []).length === 6,
      JSON.stringify(rows)
    );
    check(
      "dashboard tree: about 20px a level with a └ to the parent, the name column shorter by as much; on a phone 12px",
      /\.rows\.cos li\.d1\{margin-left:20px;grid-template-columns:minmax\(100px,220px\) 1fr\}/.test(treeHtml) &&
        /\.rows\.cos li\.d3\{margin-left:60px;/.test(treeHtml) &&
        /li\.d3::before\{content:"";position:absolute;[^}]*border-left:[^}]*border-bottom:/.test(treeHtml) &&
        /@media \(max-width:640px\)\{[\s\S]*\.rows\.cos li\.d1\{margin-left:12px\}[\s\S]*\.rows\.cos li\.d3\{margin-left:36px\}/.test(treeHtml) &&
        !html.includes('<li class="d')
    );
    check("company page: no Under select (the placement is set through Claude)", !m.companyPageHTML({ email, company }).includes('class="under"'));
    pages.push(m.companyPageHTML({ email, company }), treeHtml);
  }
  {
    // Closing a company with others under it: Top > Mid > Low > Deep, Top > Side, Other > Leaf, Solo
    const own = (hostname, o = {}) => ({ hostname, app: "site", env: "production", live: true, alias: null, runsAt: null, main: false, ...o });
    const web = { name: "site", url: "https://x.openpolsia.app", home: "https://x.openpolsia.app", live: true };
    const app = (name) => ({ ...web, name });
    const repo = (name) => ({ name, url: `https://openpolsia.com/repo/x/${name}`, app: null });
    const rev = (...r) => r.map(([currency, amount]) => ({ currency, amount }));
    const none = { slug: "x", role: "owner", appsHost: "", address: "", domains: [], parked: [], repos: [], apps: [], site: null, people: [] };
    const tree = [
      { ...none, id: "top", name: `Top "<i>'`, depth: 0, site: web, apps: [app("crm")], repos: [repo("a")], domains: [own("top.test"), own("www.top.test"), own("beta.top.test", { env: "preview" })], parked: [{ domain: "old.test", ends: null, renews: false }], traffic: { visitors: 1200, trend: "up", signups: 3 }, money: { revenue: rev(["eur", 1000], ["usd", 500]), costMicros: 2_000_000, costParts: [{ what: "Phone", micros: 2_000_000 }] } },
      { ...none, id: "mid", name: "Mid", depth: 1, phones: [{ number: "+1", text: "+1" }], money: { revenue: rev(["usd", 250]), costMicros: 0, costParts: [] } },
      { ...none, id: "low", name: "Low", depth: 2, site: web, domains: [own("low.test", { live: false })], traffic: { visitors: 34 }, money: { revenue: rev(["jpy", 700]), costMicros: 3_500_000, costParts: [{ what: "Ads", micros: 3_500_000 }] } },
      { ...none, id: "deep", name: "Deep", depth: 3, repos: [repo("b"), repo("c")], money: { revenue: rev(["eur", 99]), costMicros: 0, costParts: [] } },
      { ...none, id: "side", name: "Side", depth: 1, role: "member" },
      { ...none, id: 'o"<b>', name: "Other", depth: 0 },
      { ...none, id: "leaf", name: "Leaf", depth: 1 },
      { ...none, id: "solo", name: "Solo", depth: 0 }
    ];
    const page = m.dashboardHTML({ email, me: { id: 'u"1' }, companies: tree });
    const lis = page.slice(page.indexOf('<ul class="rows cos">'), page.indexOf("</ul>", page.indexOf('<ul class="rows cos">'))).split("<li").slice(1);
    const totals = (i) => (lis[i].match(/<span class="doms sum"><span class="soc">(.*?)<\/span><\/span>(?=<details class="rt bin"|<\/li>)/)?.[1] || "").replace(/<svg.*?<\/svg>/g, "").split("</span>").filter(Boolean).map((s) => s.replace(/<span(?: class="rev")?(?: role="img")?(?: title="([^"]*)")?>/, (_, t) => (t ? `${t} = ` : "")));
    check(
      "dashboard tree: a company's totals are its own and those of every level under it, each currency on its own, only what isn't zero",
      JSON.stringify(totals(0)) ===
        JSON.stringify(["4 companies", "3 domains = 3", "3 apps = 3", "3 repos = 3", "1 phone number = 1", "Visitors this month = 1,234", "Forms sent this month, log-ins and spam included = 3", "Revenue this month = €10.99", "Revenue this month = $7.50", "Revenue this month = ¥700", "Cost this month: Ads $3.50 · Phone $2.00 = $5.50"]) &&
        JSON.stringify(totals(2)) === JSON.stringify(["1 company", "1 domain = 1", "1 app = 1", "2 repos = 2", "Visitors this month = 34", "Revenue this month = ¥700", "Revenue this month = €0.99", "Cost this month: Ads $3.50 = $3.50"]) &&
        JSON.stringify(totals(5)) === JSON.stringify(["1 company"]),
      JSON.stringify([totals(0), totals(2), totals(5)])
    );
    check(
      "dashboard tree: the arrow and the totals only on a company with others under it; a button with the company's name, escaped; hidden until the script runs; no tree, no script",
      lis.map((l) => Number(l.includes('<button type="button" class="tg" hidden ')) + Number(l.includes('class="doms sum"'))).join("") === "22200200" &&
        page.includes('aria-expanded="true" aria-label="Companies under Top &quot;&lt;i&gt;\'"') &&
        page.includes('data-id="o&quot;&lt;b&gt;"') && page.includes('data-me="u&quot;1"') &&
        !page.includes('Top "<i>') && !page.includes('o"<b>') &&
        !/<button[^>]*class="tg"|localStorage/.test(html)
    );
    // The script on a stand-in for the list; kept: what localStorage holds (an Error: it throws)
    const js = page.match(/<div class="card" data-me[^>]*><script>([\s\S]*?)<\/script>/)[1];
    const open = (kept) => {
      const unescape = (s) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">");
      const rows = lis.map((l) => {
        const b = l.match(/data-id="([^"]*)" data-n="(\d+)"/);
        const at = b && { "data-id": unescape(b[1]), "data-n": b[2] };
        const btn = b && { hidden: true, getAttribute: (k) => at[k], setAttribute: (k, v) => (at[k] = v), closest: () => btn };
        return { hidden: false, btn, querySelector: () => btn };
      });
      const on = {}, store = { ...(kept instanceof Error || kept === undefined ? {} : { 'closed-companies:u"1': kept }) };
      let coming, shown = 0;
      const card = { getAttribute: () => 'u"1', querySelectorAll: () => rows.slice(0, shown), addEventListener: (k, f) => (on[k] = f) };
      const localStorage = {
        getItem: (k) => { if (kept instanceof Error) throw kept; return store[k] ?? null; },
        setItem: (k, v) => { if (kept instanceof Error) throw kept; store[k] = v; }
      };
      new Function("document", "localStorage", "MutationObserver", js)({ currentScript: { parentNode: card }, addEventListener: (k, f) => (on[k] = f) }, localStorage, class { constructor(f) { coming = f; } observe() {} disconnect() {} });
      const state = () => rows.slice(0, shown).map((r) => (r.hidden ? "-" : !r.btn ? "o" : r.btn.getAttribute("aria-expanded") === "true" ? "v" : ">")).join("");
      // The first three rows are in, then all
      shown = 3, coming();
      const early = state();
      shown = rows.length, on.DOMContentLoaded();
      return { early, state, store, buttons: () => rows.every((r) => !r.btn || !r.btn.hidden), click: (i) => on.click({ target: { closest: () => rows[i].btn } }) };
    };
    const key = 'closed-companies:u"1';
    const allOpen = "vvvoovoo";
    check(
      "dashboard tree: nothing stored, broken or odd state, localStorage blocked: all open, the arrows shown and working",
      [undefined, "", "{", "null", "7", '"top"', '{"top":1}', '[null,3,{},"gone"]', new Error("blocked")].every((kept) => {
        const p = open(kept);
        if (p.state() !== allOpen || !p.buttons()) return false;
        p.click(0);
        return p.state() === ">----voo";
      })
    );
    check(
      "dashboard tree: a stored closed company is closed while the list still comes in; one inside a closed one keeps its own state; a click is stored",
      (() => {
        const p = open('["top","mid"]');
        const first = [p.early, p.state()];
        p.click(0);
        const second = [p.state(), p.store[key]];
        p.click(5);
        const third = [p.state(), p.store[key]];
        p.click(1);
        return JSON.stringify([first, second, third, p.state()]) === JSON.stringify([[">--", ">----voo"], ["v>--ovoo", '["mid"]'], ["v>--o>-o", '["mid","o\\"<b>"]'], "vvvoo>-o"]);
      })()
    );
    pages.push(page);
  }
  {
    // Connected agents on /account: /start's three AIs (its order, to each one's add page), the address, Other AIs; no "Also works in"
    const box = agents.split('id="agents"')[1]?.split('<ul class="rows agents">')[0] ?? "";
    check(
      "account: Connected agents near the top (id agents): Claude, Grok Bot and ChatGPT as equal options to their add pages, the address to copy, Other AIs to /agents",
      agents.includes('<div class="card" id="agents"><h2>Connected agents</h2>') &&
        agents.indexOf('id="agents"') < agents.indexOf("<h2>About you</h2>") &&
        [...box.matchAll(/<a class="opt" href="([^"]+)"/g)].map((x) => x[1]).join() === "/add/claude,/add/grok-bot,/start/interview/chatgpt" &&
        />Claude<\/span>[\s\S]*>Grok Bot<\/span>[\s\S]*>ChatGPT<\/span>/.test(box) &&
        box.includes('<input class="url" readonly value="https://openpolsia.com/mcp"') &&
        box.includes('<a class="other" href="/agents">Other AIs</a>') &&
        !box.includes(m.alsoWorksIn()) && !box.includes('class="also"') &&
        m.accountPageHTML({ email }).includes("None yet.")
    );
  }
  check(
    "account: one compact row per agent, escaped, with Revoke",
    agents.includes("Claude &lt;img src=x onerror=&quot;alert(1)&quot;&gt;") && !agents.includes("<img src=x") && agents.includes('data-grant="g&quot;2"') && agents.includes("not used yet") && agents.includes("used 2026-12-05") && (agents.match(/>Revoke<\/button>/g) || []).length === 2 && !agents.includes("Revoke all")
  );
  {
    // 3 grants of one client: one row ×3 with the last use, opening to each with Revoke, and Revoke all of the 3
    const three = ["a", "b", "c"].map((x, i) => ({ id: `k${x}`, client: "Claude", createdAt: `2026-12-0${i + 1}T00:00:00Z`, lastUsedAt: i === 1 ? "2026-12-24T08:00:00Z" : i === 0 ? "2026-12-10T08:00:00Z" : null }));
    const g = m.accountPageHTML({ email, grants: [...three, grants[1]] });
    check(
      "account: grants of one client in one row (Claude ×3 · last used), each with its own Revoke inside, and Revoke all",
      (g.match(/<li class="grp">/g) || []).length === 1 &&
        g.includes('<li class="grp"><details><summary><span class="name">Claude ×3</span><span class="end">last used 2026-12-24</span></summary>') &&
        (g.match(/>Revoke<\/button>/g) || []).length === 4 &&
        g.includes('data-grants="ka kb kc" onclick="revokeAll(this)">Revoke all</button>') &&
        g.includes('<span class="name">Cursor</span>')
    );
  }
  check(
    "every signed-in page: the menu with the brand to /, Billing, no Agents, the name opening the email, Account and Log out (a POST), the email escaped",
    pages.every(
      (p) =>
        p.includes('<a class="opn-brand" href="/">') &&
        p.includes('href="/billing"') &&
        !p.includes('href="/mcp"') &&
        !p.includes(">Agents</a>") &&
        /<details class="opn-u"><summary>[\s\S]*?<\/summary><div class="opn-dd"><span class="opn-em" title="ada&lt;b&gt;@example.com">ada&lt;b&gt;@example.com<\/span><a class="opn-l" href="\/account"( aria-current="page")?>Account<\/a><form method="post" action="\/sign-out"><button type="submit">Log out<\/button><\/form><\/div><\/details>/.test(p) &&
        !p.includes("ada<b>")
    )
  );
  check("dashboard: one notice line, nothing else to read", (ownPart(html).match(/<p[ >]/g) || []).length === 1 && html.includes('<p class="notice">Subscribed. Thank you.</p>'));
  check("dashboard: unknown return values show nothing", m.movedNotice(new URLSearchParams("billing=<script>&payments=x")) === null);
  let parses = true;
  for (const p of pages) {
    for (const [, js] of p.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      try {
        new Function(js);
      } catch {
        parses = false;
      }
    }
  }
  check("signed-in pages: their inline scripts parse", parses);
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

// A domain bought here: the bare domain is the address, www goes to it
const bareMain = { hostname: "acme.example", guide: m.buildGuide({ hostname: "acme.example", zone: "acme.example", provider: "cloudflare", www: true }) };
const wwwOn = render(domain({ ...bareMain, bare: { possible: true, hostname: "www.acme.example", added: true, live: true, ok: true, mode: "www" } }));
const wwwOff = render(domain({ ...bareMain, bare: { possible: true, hostname: "www.acme.example", added: false, live: false, ok: false, mode: "www" } }));
check("bare address: www is the other one (Stop using it / Use it too), never called 'without www'", wwwOn.includes('<div class="dp-line">www.acme.example: ') && wwwOn.includes("Stop using it") && wwwOff.includes("www.acme.example is not used.") && wwwOff.includes("Use it too") && !/without www/.test(wwwOn + wwwOff));

// The domain page: light and dark, back link, both sections, script parses
const pageHtml = m.domainPageHTML({
  company: { id: "c1", name: "Acme </script><script>alert(1)</script>", slug: "acme" },
  app: "site",
  eligible: true,
  inactive: false,
  cloudflare: true,
  production: atCf,
  preview: null,
  showPreview: true
});
const pageScripts = [...ownPart(pageHtml).matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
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
  pageHtml.includes('href="/dashboard/acme"') &&
    pageHtml.includes('class="domain-panel" data-company="c1" data-app="site" data-env="production"') &&
    pageHtml.includes('data-env="preview"') &&
    /prefers-color-scheme:\s*dark/.test(pageHtml)
);
{
  // The dashboard's look: a card per section, no intro paragraph; other
  // addresses as rows (never a panel the script takes for a form); a
  // domain bought here with when it renews
  const full = m.domainPageHTML({
    company: { id: "c1", name: "Acme", slug: "acme" }, app: "hub", cloudflare: false, production: atCf, preview: null, showPreview: false,
    others: [{ hostname: "hub.example", env: "production", live: true }, { hostname: EVIL + ".example", env: "preview", live: false }],
    catchall: [{ zone: "hub.example", app: null, live: false }],
    registered: [{ domain: "hub.example", ends: "2027-10-02", renews: true }]
  });
  check(
    "domain page: the dashboard's cards and crumb, the AI way in one line, no paragraph of explanation",
    full.includes('<div class="card"><h2>Address</h2>') && full.includes('<p class="crumb"><a href="/dashboard">Companies</a> / <a href="/dashboard/acme">Acme</a> /</p>') &&
      full.includes('<p class="hint ai">Or ask your AI:') && (ownPart(full).match(/<p[ >]/g) || []).length === 2 && !full.includes("Once the domain is live")
  );
  check(
    "domain page: other addresses as rows with a pill, escaped, not a .domain-panel",
    full.includes('<li><span class="name"><a href="https://hub.example" target="_blank" rel="noopener">hub.example</a></span><span class="end"><span class="pill">Live</span></span></li>') &&
      full.includes('<span class="end">preview <span class="pill off">Setting up</span>') && !full.includes("<script>alert") && (full.match(/class="domain-panel"/g) || []).length === 1
  );
  check("domain page: a domain bought here says when it renews", full.includes('<span class="dp-muted">renews 2027-10-02</span>'));
}
check(
  "domain panel: each record cell labelled for a phone (the table stacks), Copy next to every name and value",
  byHand.includes('<td data-l="Type">CNAME</td>') && /<td data-l="[^"]+"><span class="dp-cell"><code>www<\/code><button type="button" class="dp-copy"/.test(byHand) && /@media \(max-width: 560px\)[\s\S]*td\[data-l\]::before/.test(pageHtml)
);
check(
  "domain panel: a pending address's actions as buttons in one row (Check now, Send the steps, Remove); a live one only Remove",
  /<div class="dp-foot"><button type="button" class="dp-b" data-dp="check">Check now<\/button><button type="button" class="dp-b" data-dp="share">Send the steps to someone<\/button><button type="button" class="dp-b" data-dp="remove">Remove<\/button><\/div>/.test(godaddy) &&
    panels.live.includes('<div class="dp-foot"><button type="button" class="dp-b" data-dp="remove">Remove</button></div>')
);
check("domain page without a preview: no preview section", !m.domainPageHTML({ company: { id: "c1", name: "A", slug: "a" }, app: "site", eligible: true, inactive: false, cloudflare: false, production: null, preview: null, showPreview: false }).includes('data-env="preview"'));

// ---------- The privacy page: where sign-ups come from (signup-source.ts) ----------
{
  const privacy = readFileSync(join(root, "public/privacy.html"), "utf8");
  check(
    "privacy page: says we store the referring site and landing page at sign-up, and the cookie that holds them",
    privacy.includes("one first-party cookie (op_src, 30 days) remembers the referring site") && privacy.includes("the landing page") && privacy.includes("When you sign up we store it with your account")
  );
  // founder-country.ts: the country only, from the connection
  check("privacy page: says we store the country you signed up from", privacy.includes("The country you signed up from, from your connection."));
  // setup-measure.ts: two 14-day totals per setup item, kept with the company (from version 2027-02-01-f, Jan's yes 27 Dec 2026)
  for (const f of ["privacy.html", "privacy-2027-02-01-f.html", "privacy-2027-02-01-h.html", "privacy-2027-02-01-i.html", "privacy-2027-02-01-j.html", "privacy-2027-02-01-k.html", "privacy-2027-02-01-l.html", "privacy-2027-02-01-e.html"]) {
    const p = f === "privacy.html" ? privacy : readFileSync(join(root, "public", f), "utf8");
    check(`${f}: says what measuring the setup plan keeps`, p.includes("two 14-day totals around it of the company's visitors, form submissions and payments (how many, and what they brought per currency)") && p.includes("Nothing about a visitor or customer: no names, emails or ids. Until the company is deleted.") && p.includes("only two 14-day totals per setup item stay longer"));
  }
  // first-run.ts: the interview's plan, pasted on the plan page (by email until 24 Dec 2026); the account's code keeps its language (plan-code.ts)
  for (const f of ["privacy.html", "privacy-2027-02-01.html", "privacy-2027-02-01-b.html", "privacy-2027-02-01-c.html", "privacy-2027-02-01-d.html", "privacy-2027-02-01-f.html", "privacy-2027-02-01-h.html", "privacy-2027-02-01-i.html", "privacy-2027-02-01-j.html", "privacy-2027-02-01-k.html", "privacy-2027-02-01-l.html", "privacy-2027-02-01-e.html"]) {
    const p = readFileSync(join(root, "public", f), "utf8");
    check(`${f}: the interview plan, pasted on the plan page; no plan by email`, p.includes("If you paste your AI's plan on the plan page") && p.includes("is kept with the language we write to you in") && !p.includes("plan@"));
  }
}

// ---------- Terms and privacy: who runs it, for the MCP-only product ----------
{
  const text = (f) => readFileSync(join(root, "public", f), "utf8").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  for (const [path, file, updated] of [["/terms", "terms.html", "20 December 2026"], ["/privacy", "privacy.html", "28 December 2026"]]) {
    const t = text(file);
    check(`${path}: run by W, KvK 64843769, both brands`, t.includes("made and run by W, a sole proprietorship in Groningen") && t.includes("KvK 64843769") && t.includes("&#79;penPolsia and Firmkit"));
    check(`${path}: no company AI, dashboard, credits or human advisors`, !/company AI|dashboard|credits|advisor/i.test(t), t.match(/.{0,60}(company AI|dashboard|credits|advisor).{0,60}/i)?.[0]);
    check(`${path}: last updated ${updated}`, t.includes(`Last updated: ${updated}`));
  }
  const terms = text("terms.html");
  check(
    "terms: the fee brackets, fee back on refunds, live Stripe writes confirmed, liability capped at 12 months, Dutch law",
    terms.includes("20% of the first €100, 10% of the part up to €1,000, 7.5% of the part up to €10,000 and 5%") &&
      terms.includes("our fee on the refunded part goes back") &&
      terms.includes("every live Stripe request that writes") &&
      terms.includes("in the 12 months before the claim and €1,000") &&
      terms.includes("Dutch law applies") &&
      terms.includes("(Rechtbank Amsterdam)")
  );
  // The landing page's footer is the site's (site-chrome.ts)
  const landingFoot = m.landingHTML(m.mcpPageHTML).split('<footer class="sf">')[1] || "";
  check("landing page footer: the support address", (landingFoot.match(/mailto:support@firmkit\.ai/g) || []).length === 1);
  check("landing page footer: Help (/help), as on the dashboard and the guides", landingFoot.includes('<a href="/help">Help</a>'));
}

// ---------- The docs page: the stores ask for a documentation URL ----------
{
  // Short (Jan, 8 Dec): what the connector directories need; what it can do
  // is /capabilities, safety /security, the steps per client /agents
  const docs = readFileSync(join(root, "public/docs.html"), "utf8");
  check("docs: no old tool names (stripeRequest, generateImage)", !docs.includes("stripeRequest") && !docs.includes("generateImage") && !docs.includes("design assets"));
  check(
    "docs: what it can do (/capabilities), safety (/security), troubleshooting and support",
    docs.includes('href="/capabilities"') &&
      docs.includes('href="/security"') &&
      docs.includes('id="troubleshooting"') &&
      docs.includes('id="support"') &&
      docs.includes('href="mailto:support@firmkit.ai"') &&
      docs.includes('href="/terms"') &&
      docs.includes('href="/privacy"') &&
      docs.includes('href="/pricing"')
  );
  check(
    "docs: how to connect, OpenPolsia's URL (the brand layer renames it) and the steps per client on /agents",
    docs.includes('id="connect"') && docs.includes("<code>https://openpolsia.com/mcp</code>") && docs.includes('href="/agents"') && !/firmkit\.cc\/(mcp|docs)/.test(docs)
  );
  // Anchors that emails sent before and store listings link to (the older weekly review's emails, store/chatgpt/plugin.json)
  check("docs: the anchors linked from elsewhere stay (#weekly-review, #support)", ['id="weekly-review"', 'id="support"'].every((a) => docs.includes(a)));
  // Served in the site's look (info-pages.ts): the text between the page's own header and footer, word for word
  const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  for (const f of ["terms", "privacy", "terms-2027-02-01", "privacy-2027-02-01", "terms-2027-02-01-b", "privacy-2027-02-01-b", "terms-2027-02-01-c", "privacy-2027-02-01-c", "terms-2027-02-01-d", "privacy-2027-02-01-d", "terms-2027-02-01-f", "privacy-2027-02-01-f", "terms-2027-02-01-h", "privacy-2027-02-01-h", "terms-2027-02-01-i", "privacy-2027-02-01-i", "terms-2027-02-01-j", "privacy-2027-02-01-j", "terms-2027-02-01-k", "terms-2027-02-01-l", "privacy-2027-02-01-k", "privacy-2027-02-01-l", "terms-2027-02-01-e", "privacy-2027-02-01-e", "security", "dpa", "domain-data", "docs", "docs-google-workspace-mail", "docs-microsoft-365-mail"]) {
    const src = readFileSync(join(root, `public/${f}.html`), "utf8");
    const out = m.inSiteLook(src, `/${f.replace(/^docs-/, "docs/")}`, { toc: f === "docs" });
    // Between the site's markers (the hashed terms and privacy: their old header and footer)
    const own = src.includes(m.SITE_HEADER_MARKER)
      ? src.slice(src.indexOf(m.SITE_HEADER_MARKER) + m.SITE_HEADER_MARKER.length, src.lastIndexOf(m.SITE_FOOTER_MARKER))
      : src.slice(src.indexOf("</div>", src.indexOf('<div class="header">')) + 6, src.lastIndexOf('<hr class="divider" />'));
    const kept = out.slice(out.indexOf("<main>"), out.indexOf("</main>")).replace(/<nav class="toc"[\s\S]*?<\/nav>/, "");
    const ids = [...src.matchAll(/ id="([^"]+)"/g)].map((x) => x[1]);
    check(
      `${f}: served in the site's look, its text and ids as written, its <title> and meta, the site's menu and footer`,
      text(kept) === text(own) &&
        ids.every((id) => out.includes(` id="${id}"`)) &&
        out.includes(src.match(/<title>[\s\S]*?<\/title>/)[0]) &&
        (src.match(/<meta name="description"[^>]*>/)?.[0] ?? "") === (out.match(/<meta name="description"[^>]*>/)?.[0] ?? "") &&
        out.includes('<link rel="canonical"') === src.includes('<link rel="canonical"') &&
        out.includes('<header class="sh">') &&
        out.includes('<footer class="sf">')
    );
  }
  const ownLinks = [...docs.matchAll(/href="([^"]+)"/g)].map((x) => x[1]).filter((h) => /^https?:\/\/([a-z0-9-]+\.)*(openpolsia\.com|firmkit\.cc)(\/|$)/.test(h));
  check("docs: links to our own pages are relative", ownLinks.length === 0, ownLinks.join(", "));
  // Every public page as served has the site's one footer (site-chrome.ts siteFooter): Who it's for, Your AI,
  // What it does, OpenPolsia, in that order. The guides and the blog through page(), the info pages through
  // inSiteLook, pricing and the home page through their markers (withSiteChrome). Also scripts/site-chrome-check.mjs
  const footHeads = (html) => [...(html.split('<footer class="sf">')[1] || "").matchAll(/<h4>([^<]+)<\/h4>/g)].map((x) => x[1]).join("|");
  const FOOT_ORDER = "Who it's for|Your AI|What it does|OpenPolsia";
  const pricingRaw = readFileSync(join(root, "public/pricing.html"), "utf8");
  check("public/pricing.html: the site's header and footer by their markers, nothing of its own", pricingRaw.includes(m.SITE_HEADER_MARKER) && pricingRaw.includes(m.SITE_FOOTER_MARKER) && !/<(footer|header|nav)[\s>]/.test(pricingRaw));
  const served = {
    "/": m.landingHTML(m.mcpPageHTML),
    "/pricing": m.withSiteChrome(pricingRaw),
    ...Object.fromEntries(Object.entries(m.INFO_PAGES).map(([p, o]) => [p, m.inSiteLook(readFileSync(join(root, `public${p.replace("/docs/", "/docs-")}.html`), "utf8"), p, o)])),
    ...m.GUIDE_PAGES
  };
  for (const [p, html] of Object.entries(served)) check(`${p}: the site's footer, its four sections in order, on both brands`, footHeads(html) === FOOT_ORDER && footHeads(m.brandText(html, m.brandOfHost("firmkit.ai"))) === FOOT_ORDER.replace("OpenPolsia", "Firmkit") && (html.match(/<footer class="sf">/g) || []).length === 1, footHeads(html));
  // The mail guides (Gmail or Outlook keeps the mail; a routing rule copies it): linked from /docs, in the sitemap, no real addresses
  const mailGuides = ["/docs/google-workspace-mail", "/docs/microsoft-365-mail"];
  check("docs: links the mail guides, the sitemap lists them", mailGuides.every((p) => docs.includes(`href="${p}"`) && m.SITE_PATHS.includes(p)));
  for (const p of mailGuides) {
    const g = readFileSync(join(root, `public${p.replace("/docs/", "/docs-")}.html`), "utf8");
    const addrs = [...g.matchAll(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g)].map((x) => x[0]);
    check(`${p}: copy and send steps, only the example addresses, the footer links /docs`, g.includes('id="copy"') && g.includes('id="send"') && g.includes('href="/dpa"') && addrs.every((a) => a === "you@yourcompany.com" || a === "yourcompany@openpolsia.app" || a === "support@firmkit.ai") && m.inSiteLook(g, p).includes('<a href="/docs">Docs</a>'), addrs.join(", "));
  }
  check("dashboard: the footer links /help and /docs", ["/help\">Help", "/docs\">Docs"].every((a) => m.dashboardHTML({ email: "a@example.com", companies: [] }).includes(`<a href="${a}</a>`)));
}

// ---------- The guides: client pages, capability pages, /agents, comparisons, the sitemap ----------
{
  const paths = Object.keys(m.GUIDE_PAGES);
  const appSource = readFileSync(join(root, "src/mcp/mcp-apps.ts"), "utf8");
  // The tools that do the work, and the names an AI sees (tool-surface.ts)
  const surfaceSource = readFileSync(join(root, "src/mcp/tool-surface.ts"), "utf8");
  const real = new Set([...Object.keys(m.TOOL_META), ...[...appSource.matchAll(/^\s+name: "(\w+)",$/gm)].map((x) => x[1]), ...[...surfaceSource.matchAll(/\bname: "(\w+)",(?: title:|$)/gm)].map((x) => x[1])]);
  const clientPaths = m.CLIENT_GUIDES.map((g) => g.path);
  const capPaths = m.CAPABILITIES.map((k) => k.path);
  check(
    "guides: every client, /agents, the capabilities and the comparisons",
    [
      "/claude", "/claude-code", "/chatgpt", "/cursor", "/codex", "/gemini", "/gemini-cli", "/grok-bot", "/dots", "/vscode",
      "/claude-cowork", "/copilot", "/windsurf", "/cline", "/zed", "/goose", "/lm-studio", "/raycast", "/perplexity", "/grok", "/le-chat", "/kimi",
      "/website", "/email", "/newsletter", "/domains", "/payments", "/social", "/booking",
      "/agents", "/features", "/alternatives/polsia", "/works-with", "/capabilities", "/cloudflare", "/for/ai-agencies", "/for/teams", "/cofounder", "/help", "/can-claude-build-a-website", "/can-chatgpt-build-a-website", "/can-grok-build-a-website", "/si-domain"
    ].every((p) => paths.includes(p)),
    paths.join(", ")
  );
  check("guides: /vs/diy is gone, to /alternatives", !paths.includes("/vs/diy") && m.GUIDE_REDIRECTS?.["/vs/diy"] === "/alternatives");
  check("guides: no per-network pages (social is one capability page)", !paths.some((p) => /^\/(post-to|networks?)\b/.test(p)));
  const titles = new Map();
  const descriptions = new Map();
  for (const [path, html] of Object.entries(m.GUIDE_PAGES)) {
    const title = html.match(/<title>([^<]+)<\/title>/)?.[1] || "";
    const description = html.match(/<meta name="description" content="([^"]+)"/)?.[1] || "";
    titles.set(title, [...(titles.get(title) || []), path]);
    descriptions.set(description, [...(descriptions.get(description) || []), path]);
    check(`${path}: title and description`, title.includes("OpenPolsia") && description.length > 50 && description.length <= 200, `${title} | ${description.length} ${description}`);
    check(
      `${path}: canonical and og: tags on openpolsia.com (brandText makes them firmkit.cc's there)`,
      html.includes(`<link rel="canonical" href="https://openpolsia.com${path}" />`) &&
        html.includes(`<meta property="og:url" content="https://openpolsia.com${path}" />`) &&
        html.includes('<meta property="og:title"') &&
        html.includes('<meta property="og:description"') &&
        html.includes('<meta property="og:image" content="https://openpolsia.com/logo-1024.png" />')
    );
    const anchors = [...html.matchAll(/<a [^>]*href="([^"]+)"/g)].map((x) => x[1]);
    check(
      `${path}: footer links /docs and /agents; own links relative; written for OpenPolsia (brandText renames it)`,
      html.includes('<a href="/docs">Docs</a>') &&
        html.includes('href="/agents"') &&
        !anchors.some((h) => /^https?:\/\/([a-z0-9-]+\.)*(openpolsia\.com|firmkit\.cc)(\/|$)/.test(h)) &&
        !html.includes("firmkit.cc/") &&
        !/https?:\/\/(?!openpolsia\.com|github\.com|chatgpt\.com|claude\.ai|polsia\.com|schema\.org|www\.sitemaps\.org)[^"'\s<]*\.(png|jpe?g|gif|webp|svg|css|js|woff2?)\b/.test(html),
      anchors.filter((h) => /^https?:\/\/([a-z0-9-]+\.)*(openpolsia\.com|firmkit\.cc)/.test(h)).join(", ")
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
    let ld = null;
    try {
      ld = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1] || "null");
    } catch {}
    const types = (ld?.["@graph"] || []).map((x) => x["@type"]);
    check(`${path}: JSON-LD parses, SoftwareApplication`, ld?.["@context"] === "https://schema.org" && types.includes("SoftwareApplication"), types.join(", "));
    if (!path.startsWith("/vs/") && path !== "/features" && path !== "/cofounder" && path !== "/alternatives") {
      const faq = ld["@graph"].find((x) => x["@type"] === "FAQPage");
      const shown = (ownPart(html).match(/<details(?! class="other")/g) || []).length;
      check(`${path}: FAQ, 3 or more, the same in the page and in FAQPage`, faq && faq.mainEntity.length >= 3 && faq.mainEntity.length === shown && faq.mainEntity.every((q) => q.name && q.acceptedAnswer.text && !/[<>]/.test(q.acceptedAnswer.text)));
    }
    const named = [...html.matchAll(/<p class="(?:tools|via)">([\s\S]*?)<\/p>/g)].flatMap((x) => [...x[1].matchAll(/<code>(\w+)<\/code>/g)].map((y) => y[1]));
    check(`${path}: tool names on cards are real tools`, named.every((n) => real.has(n)), named.filter((n) => !real.has(n)).join(", "));
  }
  const dupTitles = [...titles].filter(([, p]) => p.length > 1);
  const dupDescriptions = [...descriptions].filter(([, p]) => p.length > 1);
  check("guides: every title and description is the page's own", !dupTitles.length && !dupDescriptions.length, JSON.stringify([...dupTitles, ...dupDescriptions]));

  // Client pages
  // Our listing in ChatGPT: its address once in the code (site-kit.ts CHATGPT_LISTING), on every page that says how to
  // connect ChatGPT; the steps to add the server by hand only as the way out on /chatgpt and /help
  const kit = readFileSync(join(root, "src/platform/pages/site-kit.ts"), "utf8");
  const listing = kit.match(/CHATGPT_LISTING = [^;]*?url: "([^"]+)"/)?.[1] ?? "no listing";
  const sources = (dir) => readdirSync(join(root, dir), { recursive: true }).map((f) => join(dir, String(f))).filter((f) => /\.(ts|html|md)$/.test(f));
  const copies = ["src", "public", "skills"].flatMap(sources).filter((f) => readFileSync(join(root, f), "utf8").includes("plugin_asdk_app_"));
  check("ChatGPT: our listing's address is written once, in site-kit.ts", copies.join() === join("src", "platform", "pages", "site-kit.ts"), copies.join(", "));
  const listed = ["/chatgpt", "/dots", "/agents", "/help", "/can-chatgpt-build-a-website"];
  check("ChatGPT: every page that says how to connect it links our listing", listing.startsWith("https://chatgpt.com/plugins/") && listed.every((p) => m.GUIDE_PAGES[p].includes(`href="${listing}"`)), listed.filter((p) => !m.GUIDE_PAGES[p].includes(`href="${listing}"`)).join(", "));
  const byHand = Object.keys(m.GUIDE_PAGES).filter((p) => m.GUIDE_PAGES[p].includes("chatgpt.com/plugins\""));
  check("ChatGPT: adding the server by hand only on /chatgpt and /help, never in the start flow's texts", byHand.sort().join() === "/chatgpt,/help" && !sources("src/platform/strings").some((f) => /custom MCP server/i.test(readFileSync(join(root, f), "utf8"))), byHand.join(", "));
  const refs = new Set();
  for (const g of m.CLIENT_GUIDES) {
    const html = m.GUIDE_PAGES[g.path];
    const found = [...html.matchAll(/openpolsia\.com(?:\/|%2F)mcp(?:\?|%3F)ref(?:=|%3D)([a-z0-9-]+)/g)].map((x) => x[1]);
    // (Dots: only our listing in ChatGPT, whose server address is OpenAI's to call)
    check(`${g.path}: the connector URL carries ?ref=${g.ref}, no other ref`, (found.length > 0 || (g.ref === "dots" && html.includes(listing))) && found.every((r) => r === g.ref), found.join(", "));
    check(`${g.path}: the ref is clean (mcp-oauth.ts cleanRef) and no other page's`, /^[a-z0-9-]{1,32}$/.test(g.ref) && !refs.has(g.ref));
    refs.add(g.ref);
    check(`${g.path}: links all AIs (/agents) and the capabilities`, html.includes('href="/agents"') && capPaths.every((p) => html.includes(`href="${p}"`)));
    if (g.unproven) {
      check(`${g.path}: no steps, no mock, no claim that it works; what to use until then`, !/class="(mock|card step|card use)|works with it|What works in/.test(html) && html.includes("We can't say yes yet") && html.includes('href="/poke"') && html.includes("not affiliated with or endorsed by"));
      continue;
    }
    check(
      `${g.path}: hero in the client's colours with "<client> + OpenPolsia", 3 bullets, the CTAs and the window mock`,
      html.includes(`--c1:${g.colors[0]};--c2:${g.colors[1]};--c3:${g.colors[2]}`) &&
        html.includes(`<span>${g.name}</span><span class="plus">+</span>`) &&
        g.bullets.length === 3 &&
        (g.add ? html.includes(`>${g.add.label}</a>`) : html.includes("Copy connector URL")) &&
        html.includes(">Start free") &&
        html.includes('class="mock ')
    );
    check(
      `${g.path}: the 3 steps, the steps in full, 4 to 6 use cases, what works, the trademark line`,
      (html.match(/class="card step"/g) || []).length === 3 &&
        html.includes('id="setup"') &&
        html.includes("<h3>Step by step</h3>") &&
        g.uses.length >= 4 &&
        g.uses.length <= 6 &&
        (html.match(/class="card use"/g) || []).length === g.uses.length &&
        html.includes(`What works in ${g.name}`) &&
        html.includes(`is a product of ${g.maker}`) &&
        html.includes("not affiliated with or endorsed by")
    );
  }
  const prompts = m.CLIENT_GUIDES.flatMap((g) => g.uses.map((u) => u.prompt));
  const faqs = m.CLIENT_GUIDES.flatMap((g) => g.faq.map((f) => f[0]));
  check("client pages: their own prompts and questions (no copy with the name swapped)", new Set(m.CLIENT_GUIDES.map((g) => g.h1)).size === m.CLIENT_GUIDES.length && new Set(m.CLIENT_GUIDES.map((g) => g.usesSub)).size === m.CLIENT_GUIDES.length && new Set(faqs).size > faqs.length * 0.85 && new Set(prompts).size > prompts.length * 0.75);
  check("/chatgpt: says stripeRead, stripeWrite and the wallet tools aren't there", /Not in ChatGPT: <code>stripeRead<\/code>, <code>stripeWrite<\/code>, <code>wallet<\/code> and <code>walletSettings<\/code>/.test(m.GUIDE_PAGES["/chatgpt"]));
  check("/copilot: says the cloud agent can't use it", /cloud agent[^<]*can't use OpenPolsia/.test(m.GUIDE_PAGES["/copilot"]));

  // Capability pages
  const social = m.GUIDE_PAGES["/social"];
  check(
    "/social: every network with its status (live or pending); Reddit isn't offered",
    ["LinkedIn", "X", "Bluesky", "Mastodon", "Telegram", "Discord"].every((n) => social.includes(`<b>${n} <span class="tag">Live<`)) &&
      ["TikTok", "YouTube", "Pinterest", "Instagram", "Facebook"].every((n) => social.includes(`<b>${n} <span class="tag dim">Pending<`)) &&
      !social.includes("Reddit")
  );
  check("/email: the newsletter is there, linked", m.GUIDE_PAGES["/email"].includes("Can it send a newsletter?") && m.GUIDE_PAGES["/email"].includes('href="/newsletter"'));
  check("/newsletter: double opt-in, no imported lists, approval, 10% first, 500 on a first send, one-click unsubscribe", ["confirmed by email", "no imported lists", "when you approve", "10% first", "At most 500", "one-click unsubscribe"].every((t) => m.GUIDE_PAGES["/newsletter"].includes(t)));
  for (const p of capPaths) check(`${p}: links every client page`, clientPaths.every((c) => m.GUIDE_PAGES[p].includes(`href="${c}"`)));

  // /works-with (works-with.ts, business-fit.ts): one table, one CTA, every companion of a gap
  const ww = m.GUIDE_PAGES["/works-with"];
  const wwCompanions = [...new Set(m.gapsWithCompanions().flatMap((g) => g.use))].map((id) => m.COMPANIONS[id]);
  check(
    "/works-with: a row per gap with a companion, each companion linked to its vendor's page with an Official tag, Beta where the vendor says so",
    !!ww &&
      (ww.match(/<tr><td>/g) || []).length === m.gapsWithCompanions().length &&
      wwCompanions.every((x) => ww.includes(`<a href="${x.docs.replace(/&/g, "&amp;")}" target="_blank" rel="noopener">${x.name.replace(/&/g, "&amp;")}</a> <span class="tag">Official</span>${x.beta ? ' <span class="tag dim">Beta</span>' : ""}`))
  );
  check(
    "/works-with: each companion listed in Claude's or Grok's directory links that listing (one click there)",
    wwCompanions.every((x) => (!x.claude || ww.includes(`<a href="${x.claude}" target="_blank" rel="noopener">Claude</a>`)) && (!x.grok || ww.includes(`<a href="${x.grok}" target="_blank" rel="noopener">Grok</a>`))) && wwCompanions.some((x) => x.claude)
  );
  check(
    "/works-with: the social networks' row says where each network stands; no content calendar gap (scheduled posts cover it)",
    m.GAPS["social-networks"].networks.every((n) => ww.includes(`${n.name}: ${n.status.replace(/&/g, "&amp;")}`)) && !ww.includes("content calendar")
  );
  check(
    "/works-with: which connectors a one-person business needs in Claude: also without us, says what is ours and when not to add it, links Anthropic's pages; linked from /claude",
    ["Which connectors does a one-person business need in Claude?", "OpenPolsia or Wix", "OpenPolsia is ours.", "When do I not need OpenPolsia?", "https://support.claude.com/en/articles/11175166-"].every((t) => ww.includes(t)) &&
      m.GUIDE_PAGES["/claude"].includes('href="/works-with#claude">Which connectors') &&
      ww.includes('<h2 id="claude">Which connectors')
  );
  check("/works-with: one CTA, Add to Claude with its own ref; no capability grid or step cards", (ww.match(/class="btn /g) || []).length === 1 && ww.includes("connectorUrl=https%3A%2F%2Fopenpolsia.com%2Fmcp%3Fref%3Dworks-with") && !ww.includes('class="caps"') && !ww.includes('class="card step"'));
  check("/works-with: every guide's footer and the docs link it; not the landing page", Object.values(m.GUIDE_PAGES).every((h) => h.includes('<a href="/works-with">Works with</a>')) && m.inSiteLook(readFileSync(join(root, "public/docs.html"), "utf8"), "/docs").includes('<a href="/works-with">Works with</a>') && !readFileSync(join(root, "public/mcp.html"), "utf8").includes("/works-with"));

  // /help (help.ts): the stops, each with steps per AI, the admin's text, Still stuck; linked where people stop
  const help = m.GUIDE_PAGES["/help"] ?? "";
  const stops = help.split('<details name="stop"').slice(1);
  check(
    "/help: eight stops (voice too); each has 2 or 3 steps for Claude, Grok Bot, ChatGPT and the others, then Still stuck with an email and a call",
    ["connect", "nothing", "asks", "voice", "admin", "live", "form", "pay"].every((id, i) => stops[i]?.startsWith(` id="${id}">`)) &&
      stops.length === 8 &&
      stops.every((s) => ["claude", "grok-bot", "chatgpt", "other"].every((ai) => [2, 3].includes((s.match(new RegExp(`<ol class="for for-${ai}">[\\s\\S]*?</ol>`))?.[0].match(/<li>/g) || []).length)) && s.includes("Still stuck?") && s.includes('href="mailto:jan@firmkit.ai?') && s.includes('href="/call"'))
  );
  check(
    "/help: the admin's text says where (the Tools tab for chats, Cowork's own switch apart), to copy and to email; Firmkit's address on firmkit.ai",
    ["claude.ai/admin-settings/connectors", "go to Tools, and set every group to", "Only if we use Cowork: Organization settings → Cowork → Permissions", "/security"].every((t) => stops[4].includes(t)) && stops[4].includes('href="mailto:?subject=') && m.brandText(help, m.brandOfHost("firmkit.ai")).includes("Address: https://firmkit.ai/mcp") && !/openpolsia\.com/.test(m.brandText(stops.join(""), m.brandOfHost("firmkit.ai")))
  );
  check(
    "/help: no wrong Cowork line left in the Claude guide; every guide's footer, the docs and llms.txt link it",
    !m.GUIDE_PAGES["/claude"].includes("for connector tools") && m.GUIDE_PAGES["/claude"].includes('href="/help#admin"') && m.GUIDE_PAGES["/claude-cowork"].includes("Cowork → Permissions") && Object.values(m.GUIDE_PAGES).every((h) => h.includes('<a href="/help">Help</a>')) && readFileSync(join(root, "public/docs.html"), "utf8").includes('<a href="/help">') && m.llmsTxt("https://openpolsia.com").includes("/help")
  );

  // /mkb: gone, a 301 to the home page (GUIDE_REDIRECTS; /for/smb, where it went, is gone too); every guide in English
  check(
    "/mkb: gone, a 301 to the home page; not a page, not in the sitemap, linked nowhere; every guide in English",
    m.GUIDE_REDIRECTS["/mkb"] === "/" &&
      !paths.includes("/mkb") &&
      !m.SITE_PATHS.includes("/mkb") &&
      !m.llmsTxt("https://openpolsia.com").includes("/mkb") &&
      Object.values(m.GUIDE_PAGES).every((h) => !h.includes('href="/mkb"') && h.includes('<html lang="en">')) &&
      !readFileSync(join(root, "public/mcp.html"), "utf8").includes('href="/mkb"')
  );

  // The audience pages taken down on 24 Dec 2026 (guides.ts REMOVED_FOR_PAGES): no page, a 301 each; links: removed-pages-test.ts
  check(
    "removed audience pages: none is a page or in the sitemap; /for/agencies a 301 to /for/ai-agencies, the others to the home page",
    m.REMOVED_FOR_PAGES.length === 8 &&
      m.REMOVED_FOR_PAGES.every((p) => !paths.includes(p) && !m.SITE_PATHS.includes(p) && m.GUIDE_REDIRECTS[p] === (p === "/for/agencies" ? "/for/ai-agencies" : "/")) &&
      paths.filter((p) => p.startsWith("/for/")).sort().join(" ") === "/for/ai-agencies /for/teams"
  );
  // /for/ai-agencies (for-ai-agencies.ts; /for/agencies is a 301 to it)
  const ag = m.GUIDE_PAGES["/for/ai-agencies"];
  check(
    "/for/ai-agencies: for AI agencies rolling out the company brain at organisations of 50 to 200 people; parent company, handover as owner, payments and domains in the client's name, the builder share as on /pricing; links /for/teams and /cofounder; Add to Claude with ref ai-agencies; /for/agencies a 301 to it",
    !!ag &&
      ag.includes("<h1>A home for the AI you build for clients.</h1>") &&
      ag.includes("organisations of 50 to 200 people") &&
      ag.includes('href="/for/teams"') &&
      ag.includes('href="/cofounder"') &&
      ag.includes("with your agency as its parent") &&
      ag.includes("Invite the client as owner") &&
      ag.includes("in the client's name from day 1") &&
      ag.includes("You get 50% of what we earn from it for 12 months after the handover.") &&
      readFileSync(join(root, "public/pricing.html"), "utf8").includes("You get 50% of what we earn from it for 12 months after the handover.") &&
      ag.includes("connectorUrl=https%3A%2F%2Fopenpolsia.com%2Fmcp%3Fref%3Dai-agencies") &&
      m.GUIDE_REDIRECTS["/for/agencies"] === "/for/ai-agencies" &&
      !m.SITE_PATHS.includes("/for/agencies") &&
      Object.values(m.GUIDE_PAGES).every((h) => !h.includes('href="/for/agencies"')) &&
      !readFileSync(join(root, "public/mcp.html"), "utf8").includes('href="/for/agencies"')
  );
  // The footer (site-chrome.ts): Who it's for, Your AI (Claude, Grok, Grok Bot, All AIs), What it does, OpenPolsia, in that order; each "For" page once
  const forLinks = [["/for/teams", "For teams"], ["/for/ai-agencies", "For AI agencies"]];
  check(
    "footer: Who it's for (every For page, once, in this order), Your AI (Claude, Grok Bot, All AIs to /agents), What it does, OpenPolsia, in that order, on every guide",
    Object.values(m.GUIDE_PAGES).every((h) => {
      const foot = h.split('<footer class="sf">')[1] || "";
      const heads = [...foot.matchAll(/<h4>([^<]+)<\/h4>/g)].map((x) => x[1]);
      const ais = foot.match(/<h4>Your AI<\/h4><ul>([\s\S]*?)<\/ul>/)?.[1] || "";
      const who = foot.match(/<h4>Who it's for<\/h4><ul>([\s\S]*?)<\/ul>/)?.[1] || "";
      return (
        heads.join("|") === "Who it&#39;s for|Your AI|What it does|OpenPolsia".replace("&#39;", "'") &&
        [...who.matchAll(/href="([^"]+)"/g)].map((x) => x[1]).join(" ") === forLinks.map(([p]) => p).join(" ") &&
        forLinks.every(([p, n]) => foot.split(`<a href="${p}">${n}</a>`).length === 2 && foot.split(`href="${p}"`).length === 2) &&
        [...ais.matchAll(/href="([^"]+)"/g)].map((x) => x[1]).join(" ") === "/claude /grok-bot /agents" &&
        ais.includes("All AIs →")
      );
    })
  );
  // Every client page keeps a link: /agents lists them all, and they stay in the sitemap
  check("/agents links every client page; every client page is in the sitemap", clientPaths.every((p) => m.GUIDE_PAGES["/agents"].includes(`href="${p}"`) && m.SITE_PATHS.includes(p)));
  check(
    "/for/teams and /for/ai-agencies: in every guide's and the landing page's header and footer",
    [...Object.values(m.GUIDE_PAGES), m.landingHTML(m.mcpPageHTML)].every((h) => ["/for/teams", "/for/ai-agencies"].every((p) => h.includes(`<a class="sh-l" href="${p}"`) && h.includes(`<li><a href="${p}">`)))
  );
  check("home page: no prices", !/€400|€800|€1,000|class="pricing"/.test(m.landingHTML(readFileSync(join(root, "public/mcp.html"), "utf8"))));

  // /for/teams (for-teams.ts): for organisations of 50 to 200 people; their pain first, then the company brain, then the honest compliance part; one CTA (the waiting-list form); no prices; in the sitemap
  {
    const tm = m.GUIDE_PAGES["/for/teams"];
    const tmMain = (tm || "").split("<main>")[1]?.split("</main>")[0] || "";
    const h2s = [...tmMain.matchAll(/<h2>([^<]+)<\/h2>/g)].map((x) => x[1]);
    check(
      "/for/teams: the pain first (hero and cards), then the company brain, then GDPR, ISO 27001 and the EU AI Act as our own badges, set up with the organisations we onboard; never certified or compliant (certified today: not yet); EU storage and the DPA linked; one CTA, a call with Jan (/call), no waiting-list form; no prices, no Add to Claude, no made-up company; in the sitemap and on both brands",
      !!tm &&
        tmMain.includes("<h1>Every team uses AI its own way. Who keeps control?</h1>") &&
        h2s[0] === "What gets in the way" &&
        h2s[1] === "One company brain" &&
        h2s[2] === "GDPR, ISO 27001 and the EU AI Act" &&
        ["GDPR", "ISO 27001", "EU AI Act"].every((n) => tmMain.includes(`</svg>${n}</span>`)) &&
        tmMain.includes("For organisations we onboard: GDPR, ISO 27001 and EU AI Act, set up with you.") &&
        tmMain.includes("ISO 27001 certified today?</summary><p>Not yet.") &&
        !/\b(is|are|we're|fully|already) (ISO[ -]?27001 |SOC ?2 )?(certified|compliant)\b|compliant out of the box|guarantee|per-person audit|single sign-on (is|are) (here|available)|<img/i.test(tmMain) &&
        tmMain.includes('href="/security#eu"') &&
        tmMain.includes('href="/dpa"') &&
        (tmMain.match(/<a class="btn [^"]+" href="\/call">/g) || []).length === 2 &&
        (tmMain.match(/class="btn /g) || []).length === 2 &&
        !tmMain.includes('<form class="join"') &&
        !/[€$]\d|class="pricing"|connectorUrl|href="\/pricing"|Tidewater|data:image/.test(tmMain) &&
        m.SITE_PATHS.includes("/for/teams") &&
        m.sitemapXml().includes("/for/teams</loc>") &&
        m.brandText(tm, m.brandOfHost("firmkit.ai")).includes("Is Firmkit ISO 27001 certified today?") &&
        !m.brandText(tm, m.brandOfHost("firmkit.ai")).includes("OpenPolsia"),
      h2s.join(" | ")
    );
  }

  // /can-claude-build-a-website (claude-website.ts): also the ways without us, whose page it is, when we're the wrong choice, its sources
  const cw = m.GUIDE_PAGES["/can-claude-build-a-website"];
  check(
    "/can-claude-build-a-website: the two ways without us, Wix's connector, an artifact on your own domain, says it's ours and when not to choose it, links Anthropic's pages; in the sitemap; linked from /claude and /website",
    ["Claude alone", "Claude + your own host and Stripe", "OpenPolsia is ours.", "When is OpenPolsia the wrong choice?", "not affiliated with or endorsed by Anthropic", "https://support.claude.com/en/articles/9547008-share-artifacts", 'id="artifact"', "Can I put a Claude artifact on my own domain?", "Is OpenPolsia the only connector that builds a website?"].every((t) => cw.includes(t)) &&
      m.SITE_PATHS.includes("/can-claude-build-a-website") &&
      ["/claude", "/website"].every((p) => m.GUIDE_PAGES[p].includes('href="/can-claude-build-a-website"'))
  );
  // /can-chatgpt-build-a-website (chatgpt-website.ts): the same, and that ChatGPT does it without us on a paid plan
  const gw = m.GUIDE_PAGES["/can-chatgpt-build-a-website"];
  check(
    "/can-chatgpt-build-a-website: ChatGPT Sites first, says what is ours and when not to choose it, links OpenAI's pages; in the sitemap; linked from /chatgpt, /website and the Claude page",
    ["ChatGPT Sites", "ChatGPT + your own host and Stripe", "OpenPolsia is ours.", "When is OpenPolsia the wrong choice?", "not affiliated with or endorsed by OpenAI", "https://help.openai.com/en/articles/20001339-creating-and-using-chatgpt-sites"].every((t) => gw.includes(t)) &&
      m.SITE_PATHS.includes("/can-chatgpt-build-a-website") &&
      ["/chatgpt", "/website", "/can-claude-build-a-website"].every((p) => m.GUIDE_PAGES[p].includes('href="/can-chatgpt-build-a-website"'))
  );
  // /can-grok-build-a-website (grok-website.ts): the same, and that Grok hosts a site without us, also on an own domain
  const xw = m.GUIDE_PAGES["/can-grok-build-a-website"];
  check(
    "/can-grok-build-a-website: Grok Build first, says what is ours and when not to choose it, links xAI's pages; in the sitemap; linked from /grok, /website and the Claude and ChatGPT pages",
    ["Grok Build", "Grok + your own host and Stripe", "OpenPolsia is ours.", "When is OpenPolsia the wrong choice?", "not affiliated with or endorsed by SpaceXSI", "https://grok.com/news/grok-build-for-everyone"].every((t) => xw.includes(t)) &&
      m.SITE_PATHS.includes("/can-grok-build-a-website") &&
      ["/grok", "/website", "/can-claude-build-a-website", "/can-chatgpt-build-a-website"].every((p) => m.GUIDE_PAGES[p].includes('href="/can-grok-build-a-website"'))
  );
  // /perplexity: what people search for there is the custom remote MCP connector, so the title, the steps, the CLI and what to do when it fails
  const pp = m.GUIDE_PAGES["/perplexity"];
  check(
    "/perplexity: titled for the custom remote MCP connector, with the CLI's two lines, help when it won't connect and Perplexity's own guides",
    pp.includes("<title>Perplexity: add a custom remote MCP connector | OpenPolsia</title>") &&
      ["perplexity computer connectors create OpenPolsia --url", "perplexity computer connectors connect OpenPolsia", "It won't connect. What now?", "13915507-adding-custom-remote-connectors", "2026091802-troubleshooting-connectors"].every((t) => pp.includes(t))
  );
  // /codex: people search for "codex mcp add" and "how to add mcp to codex", so the title, any server (remote and local), the three places and OpenAI's own guide
  const cx = m.GUIDE_PAGES["/codex"];
  check(
    "/codex: titled for codex mcp add, with any other server, the IDE extension and the desktop app, help when it won't connect and OpenAI's own guide",
    cx.includes("<title>Codex MCP: add a server with codex mcp add | OpenPolsia</title>") &&
      ["codex mcp add OpenPolsia --url", "codex mcp login OpenPolsia", "codex mcp add my-server --url", "npx -y @upstash/context7-mcp", "Restart extension", "won't connect. What now?", "https://learn.chatgpt.com/docs/extend/mcp"].every((t) => cx.includes(t))
  );
  // /cline: people search for "cline mcp" and "cline add mcp server", so the title, today's route (Customize since 4.0), any server, the shared file, and that Cline accounts end on 15 January 2027
  const cl = m.GUIDE_PAGES["/cline"];
  check(
    "/cline: titled for adding a remote MCP server, with Customize, the CLI, the shared file, any other server, help when it won't connect and Cline's own pages",
    cl.includes("<title>Cline MCP: how to add a remote MCP server | OpenPolsia</title>") &&
      ["Add Remote Server", "cline mcp add OpenPolsia", "~/.cline/data/settings/cline_mcp_settings.json", "@modelcontextprotocol/server-filesystem", "won't connect. What now?", "15 January 2027", "https://docs.cline.bot/mcp/mcp-overview", "https://docs.cline.bot/joining-replit"].every((x) => cl.includes(x))
  );
  // An address with "?ref=" outside quotes stops in zsh, the Mac's default shell: "no matches found"
  const bare = Object.entries(m.GUIDE_PAGES).filter(([, h]) => /mcp add [^"<\n]*https:\/\/[^\s"<]*\?ref=/.test(h.replace(/&quot;/g, '"')));
  check("every page's mcp add command has its address in quotes", bare.length === 0, bare.map(([p]) => p).join(", "));
  // /email: the services with an MCP server, each linked to its own page, ours marked as ours with when not to pick it; linked from /agents, where Google shows the question
  check(
    "/email: seven email services with an MCP server, each with its own page; ours named as ours; linked from /agents",
    ["resend.com/docs/mcp-server", "developers.mailersend.com/mcp", "sidemail.io/docs/mcp-server/", "elasticemail.com/mcp", "docs.mailtrap.io/for-ai-agents/tools/mcp-server", "github.com/mailgun/mailgun-mcp-server", "github.com/ActiveCampaign/postmark-mcp", "OpenPolsia (ours)", "Choose one of the seven"].every((t) => m.GUIDE_PAGES["/email"].includes(t)) &&
      m.GUIDE_PAGES["/agents"].includes('href="/email#mcp-servers"')
  );
  // Google isn't the only way in (sign-in-choices.ts): a guide that tells how to sign in to us names the others too
  const googleOnly = Object.entries(m.GUIDE_PAGES).filter(([, h]) => /[Ss]ign(s|ed)? in with Google(?!, Microsoft)|same Google account/.test(h));
  check("every guide that says how to sign in names Google, Microsoft and the emailed link", googleOnly.length === 0 && m.GUIDE_PAGES["/claude"].includes("Sign in with Google, Microsoft or a link we email you"), googleOnly.map(([p]) => p).join(", "));
  // Email on an own domain asks for more than a card (paywall.ts mail_domain): the guides say so
  for (const p of ["/email", "/can-claude-build-a-website", "/can-chatgpt-build-a-website", "/can-grok-build-a-website"])
    check(`${p}: email on your domain names the top-up or auto-recharge`, !/\(with a saved card\)|Yes, with a saved card;/.test(m.GUIDE_PAGES[p]) && m.GUIDE_PAGES[p].includes("with a saved card and auto-recharge or a monthly top-up"));
  for (const p of ["/domains", "/si-domain"])
    check(`${p}: email on your domain names the top-up or auto-recharge`, m.GUIDE_PAGES[p].includes("apps past the free limits, need a saved card with auto-recharge or a monthly top-up"));
  // /si-domain (si-domain.ts): the registry's rules with its own links, our price from one constant, when not to pick it
  const si = m.GUIDE_PAGES["/si-domain"];
  check(
    "/si-domain: links Register.si's terms, names our registrar, says when .si is the wrong choice; in the sitemap; linked from /domains",
    ["https://www.register.si/en/general-terms/", "Openprovider", "When is .si the wrong choice?", "1 year at a time"].every((t) => si.includes(t)) &&
      /\$\d+\.\d\d a year/.test(si) &&
      m.SITE_PATHS.includes("/si-domain") &&
      m.GUIDE_PAGES["/domains"].includes('href="/si-domain"')
  );
  // /cofounder (cofounder.ts): the ask, contact by /call or X, no email address in the page's own text; linked from every page's footer
  const cof =m.GUIDE_PAGES["/cofounder"];
  const cofMain = (cof || "").split("<main>")[1]?.split("</main>")[0] || "";
  check(
    "/cofounder: an AI agency for organisations of 50 to 200 people, who brings the customers and the adoption work; the company brain is ours; links /for/ai-agencies and /for/teams; shares by agreement; /call and X; the repo and the blog post; no email address, no hours",
    !!cof &&
      cofMain.includes("Looking for an AI agency as co-founder") &&
      cofMain.includes("You bring the customers and the adoption work") &&
      cofMain.includes("organisations of 50 to 200 people") &&
      cofMain.includes('href="/for/ai-agencies"') &&
      cofMain.includes('href="/for/teams"') &&
      cofMain.includes("Shares, by agreement.") &&
      cofMain.includes('href="/call"') &&
      cofMain.includes('href="https://x.com/janwilmake"') &&
      cofMain.includes('href="https://github.com/firmkit-ai/firmkit"') &&
      cofMain.includes('href="/blog/we-built-cloudflare-on-top-of-cloudflare"') &&
      !/@|mailto:/.test(cofMain) &&
      !/\bhours?\b/i.test(cofMain)
  );
  check("/cofounder: every page's footer links it", Object.values(m.GUIDE_PAGES).every((h) => h.includes(`<a href="/cofounder">We're looking for an AI agency as co-founder</a>`)));

  // /capabilities (compare.ts): one compact table, a row per capability (capability, OpenPolsia, the usual tool, price), each row linking its own page; Add to Claude at the top and bottom
  const cmp = m.GUIDE_PAGES["/capabilities"];
  const cmpRows = [...cmp.matchAll(/<tr id="([a-z]+)">([\s\S]*?)<\/tr>/g)];
  check(
    "/capabilities: one table, a row per capability (website, email, domains, payments, phone, booking, video calls, social, ads, analytics, repos) with 4 cells and both prices",
    (cmp.match(/<table>/g) || []).length === 1 &&
      cmp.includes("<tr><th>Capability</th><th>OpenPolsia</th><th>The usual tool</th><th>Price</th></tr>") &&
      ["website", "email", "domains", "payments", "phone", "booking", "meetings", "social", "ads", "analytics", "repos"].every((id) => cmpRows.some((r) => r[1] === id)) &&
      cmpRows.every((r) => (r[2].match(/<td>/g) || []).length === 4 && /<small>[^<]+: [^<]+<\/small><\/td>$/.test(r[2]))
  );
  check(
    "/capabilities: each row links its capability page",
    m.CAPABILITIES.map((k) => k.path).filter((p) => p !== "/newsletter").every((p) => cmpRows.some((r) => r[2].startsWith(`<td><a href="${p}">`)))
  );
  check("/capabilities: coming from Cloudflare links /cloudflare", cmp.includes('<a href="/cloudflare">'));
  check("/capabilities: Add to Claude at the top and the bottom, with its own ref", (cmp.match(/connectorUrl=https%3A%2F%2Fopenpolsia\.com%2Fmcp%3Fref%3Dcapabilities/g) || []).length === 2);
  check("/capabilities: ads say they aren't open to every company yet", /id="ads">[\s\S]*?Opening soon/.test(cmp));

  // /cloudflare (cloudflare.ts): the comparison, the steps with real tool names, who should stay, a FAQ; HowTo and FAQPage
  const cf = m.GUIDE_PAGES["/cloudflare"];
  const cfLd = JSON.parse(cf.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1])["@graph"];
  const cfHow = cfLd.find((x) => x["@type"] === "HowTo");
  const cfTools = [...cf.matchAll(/<td><code>[\s\S]*?<\/td>/g)].flatMap((x) => [...x[0].matchAll(/<code>(\w+)<\/code>/g)].map((y) => y[1]));
  check(
    "/cloudflare: the comparison, 10 steps, who should stay and the FAQ, in that order; HowTo with the same 10 steps",
    /Cloudflare or OpenPolsia[\s\S]*The move, step by step[\s\S]*Who should stay on Cloudflare[\s\S]*Questions/.test(cf) &&
      cfHow?.step?.length === 10 &&
      cfHow.step.every((s, i) => s["@type"] === "HowToStep" && s.position === i + 1 && cf.includes(`<td>${i + 1}. ${s.name}</td>`))
  );
  check("/cloudflare: the tools named in the steps are real tools", cfTools.length >= 8 && cfTools.every((n) => real.has(n)), cfTools.filter((n) => !real.has(n)).join(", "));
  check("/cloudflare: links the blog post; the post links back", cf.includes('href="/blog/moving-from-cloudflare-to-firmkit"') && readFileSync(join(root, "blog/moving-from-cloudflare-to-firmkit.md"), "utf8").includes("](/cloudflare)"));
  check("/cloudflare: in the footer of every page, and in llms.txt", Object.values(m.GUIDE_PAGES).every((h) => h.includes('<a href="/cloudflare">From Cloudflare</a>')) && m.llmsTxt("https://openpolsia.com").includes("https://openpolsia.com/cloudflare\n"));

  // /agents
  const agents = m.GUIDE_PAGES["/agents"];
  // The three we optimise for, in /start's order: first-run.ts INTERVIEW_AIS, then ChatGPT (first-run-pages.ts interviewPageHTML)
  const interviewAis = JSON.parse(readFileSync(join(root, "src/platform/first-run.ts"), "utf8").match(/export const INTERVIEW_AIS = (\[[^\]]*\])/)?.[1] || "[]");
  const topRefs = [...interviewAis, "chatgpt"];
  const topGuides = topRefs.map((r) => m.CLIENT_GUIDES.find((g) => g.ref === r));
  const top3 = agents.split('<div class="grid g3 top3">')[1]?.split("</section>")[0] || "";
  const topNames = [...top3.matchAll(/<h2>([^<]+?)(?: <span|<\/h2>)/g)].map((x) => x[1]);
  check(
    "/agents: the three AIs of /start first, as big cards in its order (Claude, Grok Bot, ChatGPT), each with its line and button; ChatGPT's opens our listing",
    topRefs.join() === "claude,grok-bot,chatgpt" &&
      topNames.join() === topGuides.map((g) => g?.name).join() &&
      (top3.match(/<div class="card">/g) || []).length === 3 &&
      top3.includes(`class="btn btn-ink" href="${topGuides[0].add.href}" target="_blank" rel="noopener">Add to Claude</a>`) &&
      top3.includes('class="btn btn-ink" href="/grok-bot">Add to Grok Bot</a>') &&
      top3.includes(`class="btn btn-ink" href="${listing}" target="_blank" rel="noopener">Open in ChatGPT</a>`) &&
      top3.includes("Listed there as Firmkit.") &&
      agents.indexOf('class="grid g3 top3"') < agents.indexOf('id="clients"'),
    topNames.join(", ")
  );
  check(
    "/agents: every other client below as a logo tile (logo and name only), no card text, no table",
    (agents.match(/<a class="lg" href="/g) || []).length === m.CLIENT_GUIDES.length - 3 &&
      m.CLIENT_GUIDES.filter((g) => !topRefs.includes(g.ref)).every((g) => agents.includes(`<a class="lg" href="${g.path}">`) && agents.includes(`<b>${g.name}</b></a>`)) &&
      !topGuides.some((g) => agents.includes(`<a class="lg" href="${g.path}">`)) &&
      !agents.includes('class="tags"') &&
      !agents.includes("<table")
  );
  check(
    "/agents: links every client's guide, the plain URL; the title and description name the three first",
    m.CLIENT_GUIDES.every((g) => agents.includes(`href="${g.path}"`)) &&
      agents.includes(">https://openpolsia.com/mcp</pre>") &&
      agents.includes("<title>OpenPolsia in your AI: Claude, Grok Bot, ChatGPT and more</title>") &&
      agents.includes('content="How to add OpenPolsia to Claude, Grok Bot, ChatGPT and ')
  );

  // /alternatives (alternatives.ts): Polsia, NanoCorp, Foundable, Cofounder, Lovable and Base44, each with its H1, the table, who should choose them, the FAQ (FAQPage), the trademark line, the date checked, one CTA (Get started); the index lists them; the footer and llms.txt link it
  const altNames = { "/alternatives/polsia": "Polsia", "/alternatives/nanocorp": "NanoCorp", "/alternatives/foundable": "Foundable", "/alternatives/cofounder": "Cofounder", "/alternatives/lovable": "Lovable", "/alternatives/base44": "Base44" };
  const altPaths = Object.keys(altNames);
  const altChecked = { "/alternatives/polsia": "26 December 2026", "/alternatives/nanocorp": "23 December 2026", "/alternatives/foundable": "23 December 2026", "/alternatives/cofounder": "23 December 2026" };
  check("/alternatives: the index and the six pages exist, in the sitemap", ["/alternatives", ...altPaths].every((p) => paths.includes(p) && m.SITE_PATHS.includes(p)));
  for (const p of altPaths) {
    const html = m.GUIDE_PAGES[p];
    const name = altNames[p];
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1])["@graph"];
    check(
      `${p}: title, H1, table, who should choose, FAQPage, trademark line, date checked`,
      html.includes(`<title>${name} alternative: OpenPolsia`) &&
        html.includes(`<h1>${name} alternative: OpenPolsia</h1>`) &&
        html.includes(`<tr><th></th><th>${name}</th><th>OpenPolsia</th></tr>`) &&
        html.includes('<tr class="price"><td>Price</td>') &&
        html.includes(`<h2>Who should choose ${name}</h2>`) &&
        ld.some((x) => x["@type"] === "FAQPage") &&
        html.includes(`${name} is a trademark of its owner, named only to compare; OpenPolsia is not affiliated with it.`) &&
        html.includes(`checked ${altChecked[p] || "14 December 2026"}`)
    );
    check(`${p}: one CTA, Get started to /start (top and bottom), no logo of theirs`, (html.match(/class="btn /g) || []).length === 2 && (html.match(/<a class="btn btn-ink" href="\/start">Get started<\/a>/g) || []).length === 2 && !/<(svg|img)[^>]*(aria-label|alt)="(Polsia|NanoCorp|Foundable|Cofounder|Lovable|Base44)/i.test(html));
    check(`${p}: links the index and /capabilities`, html.includes('href="/alternatives"') && html.includes('href="/capabilities"'));
  }
  const altIndex = m.GUIDE_PAGES["/alternatives"];
  check("/alternatives: links each page, every trademark line, Get started", altPaths.every((p) => altIndex.includes(`href="${p}"`)) && Object.values(altNames).every((n) => altIndex.includes(`${n} is a trademark of its owner`)) && altIndex.includes('href="/start">Get started</a>'));
  check("/alternatives: in every guide's footer and in llms.txt", Object.values(m.GUIDE_PAGES).every((h) => h.includes('<a href="/alternatives">Alternatives</a>')) && m.llmsTxt("https://openpolsia.com").includes("https://openpolsia.com/alternatives\n"));
  check(
    "/vs/polsia: gone, a 301 to /alternatives/polsia; not a page, not in the sitemap, linked nowhere",
    m.GUIDE_REDIRECTS["/vs/polsia"] === "/alternatives/polsia" &&
      !paths.includes("/vs/polsia") &&
      !m.SITE_PATHS.includes("/vs/polsia") &&
      !m.llmsTxt("https://openpolsia.com").includes("/vs/polsia") &&
      Object.values(m.GUIDE_PAGES).every((h) => !h.includes('href="/vs/polsia"')) &&
      !readFileSync(join(root, "public/mcp.html"), "utf8").includes('href="/vs/polsia"') &&
      Object.values(m.GUIDE_REDIRECTS).every((to) => paths.includes(to) || to === "/")
  );
  check(
    "/alternatives/polsia: what changed on 15 December, what we don't know, how to move, and that we aren't Polsia",
    ["Legacy Sign In", "We found no statement on how long the company builder stays", "Export your code and data now", "We are not Polsia.", "<b>With work:</b>"].every((t) => m.GUIDE_PAGES["/alternatives/polsia"].includes(t))
  );
  check(
    "/alternatives/polsia: how to log in to, cancel and what Polsia costs, each from Polsia's own help page, and that we aren't Polsia's login",
    ["log-in-to-polsia", "cancel-and-manage-billing", "standard-pro-and-max-plans"].every((t) => m.GUIDE_PAGES["/alternatives/polsia"].includes(`href="https://help.polsia.com/${t}"`)) && m.GUIDE_PAGES["/alternatives/polsia"].includes("Not here: we are not Polsia.") && m.GUIDE_PAGES["/alternatives/polsia"].includes("Only in your Polsia account: we are not Polsia.")
  );
  {
    const html = m.GUIDE_PAGES["/alternatives/polsia"];
    const cost = html.split("<h2>Is Polsia free? What it costs</h2>")[1]?.split("</section>")[0] || "";
    check(
      "/alternatives/polsia: what Polsia costs in its own section, before the long table: plans, fees, how to cancel (the link lands on an open answer), our price, that we aren't Polsia",
      ["$20 a month", "$50 a month", "$100 or $200 a month", "3% of each payment", "20% of the ad budget", ">its plans page</a> for which plan includes ads", "Polsia's help pages say free accounts get starter credits", "We are not Polsia", 'href="https://help.polsia.com/your-free-trial"', 'href="https://help.polsia.com/standard-pro-and-max-plans"', 'href="https://help.polsia.com/cancel-and-manage-billing"', 'href="https://polsia.com/terms"', 'href="#cancel"', "<b>What OpenPolsia costs:</b> Companies free.", 'href="/pricing"'].every((t) => cost.includes(t)) &&
        html.includes('<meta name="description" content="We are not Polsia. ') &&
        html.includes('<details id="cancel" open><summary>How do I cancel my Polsia subscription?') &&
        html.indexOf("<h2>Is Polsia free? What it costs</h2>") < html.indexOf("<h2>Polsia and OpenPolsia</h2>")
    );
  }
  check("/alternatives/polsia: says where OpenPolsia comes from", m.GUIDE_PAGES["/alternatives/polsia"].includes("OpenPolsia started as an open-source take on the same idea."));

  // The docs (its text links /agents; the site's footer every client page and the comparisons) and the landing page link them
  const docs = m.inSiteLook(readFileSync(join(root, "public/docs.html"), "utf8"), "/docs", { toc: true });
  const docLinks = ["/claude", "/grok-bot", "/agents", "/alternatives"];
  check("docs: links the footer's AIs, all AIs (/agents) and the comparisons", docLinks.every((p) => docs.includes(`href="${p}"`)), docLinks.filter((p) => !docs.includes(`href="${p}"`)).join(", "));
  const landing = readFileSync(join(root, "public/mcp.html"), "utf8");
  // The landing page with its shared parts (pages/landing.ts), the site's footer (site-chrome.ts)
  const lp = m.landingHTML(landing);
  check("landing page footer: /alternatives and llms.txt; no vs DIY", ['<a href="/alternatives">', '<a href="/llms.txt">llms.txt</a>'].every((a) => (lp.split('<footer class="sf">')[1] || "").includes(a)) && !lp.includes('href="/vs/diy"'));
  check("landing page: every text filled in, the Claude app on a phone", !/<!--lp:|\{\{|\{brand\}|\{grokBot\}|\{claude\}/.test(lp) && lp.includes('<div class="device">'));
  // (GO, and Start in the bar a phone keeps at the bottom once the field scrolled out of view: back to it)
  check("landing page: the social or website field (then sign in and the interview: first-run.ts), no way past it", (lp.match(/class="cta[ "]/g) || []).length === 2 && lp.includes('<div class="sticky-start" id="sticky-start"><a class="cta start" href="#w-url"') && lp.includes('<form class="join" method="post" action="/waitlist"') && lp.includes('<input type="hidden" name="to" value="interview">') && !lp.includes('class="nobiz"') && !lp.includes('href="/start"') && !lp.includes('class="caps"') && !lp.includes('class="card step"'));
  const also = m.alsoWorksIn();
  const alsoLinks = [...also.matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
  const plus = Number(also.match(/>\+(\d+)<\/a>/)?.[1]);
  check("Also works in: client pages and +N to /agents", alsoLinks.length >= 6 && alsoLinks.slice(0, -1).every((h) => m.CLIENT_GUIDES.some((g) => g.path === h)) && alsoLinks.at(-1) === "/agents" && plus === m.CLIENT_GUIDES.length - alsoLinks.length, alsoLinks.join(", ") + " +" + plus);
  check("Also works in: the ones for a phone first, then ChatGPT; no developer tools", alsoLinks.join() === "/grok,/poke,/pally,/gemini,/grok-bot,/raycast,/chatgpt,/perplexity,/agents", alsoLinks.join(", "));
  // /phone: the same clients as the start flow on a phone (clients.ts phone)
  const phone = m.GUIDE_PAGES["/phone"].split("<h1>")[1].split("</section>")[0];
  const onPhone = m.CLIENT_GUIDES.filter((g) => phone.includes(`href="${g.path}"`) && g.phone).length;
  check("/phone: every client that works on a phone, not Instinct", onPhone === m.CLIENT_GUIDES.filter((g) => g.phone).length && !phone.includes('href="/instinct"') && !m.CLIENT_GUIDES.some((g) => g.unproven && g.phone), m.CLIENT_GUIDES.filter((g) => g.phone && !phone.includes(`href="${g.path}"`)).map((g) => g.path).join(" "));
  // Claude's app takes the plain link on an iPhone and shows no form
  const adds = Object.entries({ ...m.GUIDE_PAGES, "/mcp": m.ADD_TO_CLAUDE_URL + '"' }).flatMap(([p, h]) => [...h.matchAll(/https:\/\/claude\.ai\/customize\/connectors\?modal=[^"]+(?=")/g)].map((x) => [p, x[0]]));
  check("Add to Claude: every page's link stays in the browser on an iPhone", adds.length >= 9 && adds.every(([, h]) => h.endsWith("#no_universal_links")), adds.filter(([, h]) => !h.endsWith("#no_universal_links")).join(" "));
  // One-click links hold the server's entry in base64: renamed inside too
  const firmkit = m.brandOfHost("firmkit.ai");
  for (const p of ["/cursor", "/lm-studio"]) {
    const entry = (html) => [...html.matchAll(/config=([^"&]+)"/g)].map((x) => JSON.parse(atob(decodeURIComponent(x[1]))).url);
    const own = entry(m.GUIDE_PAGES[p]);
    const theirs = entry(m.brandText(m.GUIDE_PAGES[p], firmkit));
    check(`${p}: the one-click link has the address, on each brand`, own.length > 0 && own.every((u) => u === `https://openpolsia.com/mcp?ref=${p.slice(1)}`) && theirs.length === own.length && theirs.every((u) => u === `https://firmkit.ai/mcp?ref=${p.slice(1)}`), [...own, ...theirs].join(" "));
  }
  const lpScripts = [...lp.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
  let lpParses = lpScripts.length >= 1;
  for (const js of lpScripts) {
    try {
      new Function(js);
    } catch {
      lpParses = false;
    }
  }
  check("landing page: inline scripts parse", lpParses);

  // The sitemap and robots.txt of the brand sites
  const all = ["/", "/pricing", "/docs", "/terms", "/privacy", ...paths];
  check("sitemap: the landing page, pricing, docs, terms, privacy and every guide", all.every((p) => m.SITE_PATHS.includes(p)) && new Set(m.SITE_PATHS).size === m.SITE_PATHS.length, all.filter((p) => !m.SITE_PATHS.includes(p)).join(", "));
  const xml = m.sitemapXml({ "/claude": "2026-12-14" });
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((x) => x[1]);
  check(
    "sitemap.xml: a <loc> per page, all on openpolsia.com (SEO_HOME, on every host), no query, no trailing slash",
    m.SEO_HOME === "https://openpolsia.com" &&
      xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>') &&
      locs.length === m.SITE_PATHS.length &&
      locs.every((l) => l.startsWith("https://openpolsia.com/") && !/[?#]/.test(l) && (l === "https://openpolsia.com/" || !l.endsWith("/"))) &&
      locs.includes("https://openpolsia.com/claude") &&
      !/firmkit\.(ai|cc)/.test(xml)
  );
  check("sitemap.xml: <lastmod> where known, a post's date before that", xml.includes("<loc>https://openpolsia.com/claude</loc><lastmod>2026-12-14</lastmod>") && /<loc>https:\/\/openpolsia\.com\/blog\/[^<]+<\/loc><lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/.test(xml));
  check("sitemap: no address that redirects or is noindex (/mcp, /start, /dashboard, ?ref=)", !m.SITE_PATHS.some((p) => /^\/(mcp|start|dashboard|account|admin|sign-in|oauth|connect)(\/|$)|[?#]/.test(p)));
  const llms = ["openpolsia.com", "firmkit.ai"].map((h) => [h, m.llmsTxt(`https://${h}`)]);
  check(
    "llms.txt: the brand's own MCP address and name; the pages on openpolsia.com (SEO_HOME)",
    llms.every(([h, t]) => t.includes(`MCP server: https://${h}/mcp\n`) && t.includes("- Prices: https://openpolsia.com/pricing\n") && t.includes("- Steps for each AI: https://openpolsia.com/agents\n")) &&
      llms[1][1].startsWith("# Firmkit\n") &&
      !/Open ?Polsia\b/.test(llms[1][1].replace(/github\.com\/[\w-]+\/openpolsia/, ""))
  );
  const robots = m.robotsTxt();
  check("robots.txt (one for every host): allows the site, keeps out dashboard and API, names the sitemap on openpolsia.com", /^User-agent: \*$/m.test(robots) && robots.includes("Disallow: /dashboard") && robots.includes("Disallow: /api/") && robots.includes("Disallow: /start") && robots.includes("Sitemap: https://openpolsia.com/sitemap.xml") && !/^Disallow: \/$/m.test(robots));

  // Every public page served on firmkit.ai (sitePage): in Firmkit's words, its addresses for search engines on openpolsia.com
  const fk = m.brandOfHost("firmkit.ai");
  for (const [path, raw] of [...Object.entries(m.GUIDE_PAGES), ["/", m.landingHTML(m.mcpPageHTML)], ["/pricing", m.pricingPageHTML], ["/docs", m.docsPageHTML]]) {
    const html = m.sitePage(raw, fk, path);
    const canon = [...html.matchAll(/<link rel="canonical" href="([^"]+)"/g)].map((x) => x[1]);
    const ogUrl = html.match(/<meta property="og:url" content="([^"]+)"/)?.[1];
    const ld = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((x) => x[1]).join("");
    const ldUrls = [...ld.matchAll(/"(?:url|@id|item|mainEntityOfPage)":"(https:\/\/[^"]+)"/g)].map((x) => x[1]).filter((u) => /openpolsia\.com|firmkit\./.test(u));
    check(
      `firmkit.ai${path}: canonical, og:url and JSON-LD urls on https://openpolsia.com${path}; the text says Firmkit`,
      canon.length === 1 &&
        canon[0] === `https://openpolsia.com${path}` &&
        (ogUrl === undefined || ogUrl === canon[0]) &&
        ldUrls.every((u) => u.startsWith("https://openpolsia.com/")) &&
        !/<title>[^<]*Open ?Polsia/.test(html) &&
        /<title>[^<]*Firmkit/.test(html),
      `${canon.join(" ")} | ${ogUrl} | ${ldUrls.filter((u) => !u.startsWith("https://openpolsia.com/")).join(" ")}`
    );
  }
  // The landing page's languages: hreflang alternates on openpolsia.com too
  const fkLanding = m.sitePage(m.landingHTML(m.mcpPageHTML), fk, "/");
  check("firmkit.ai landing page: hreflang alternates on openpolsia.com", [...fkLanding.matchAll(/<link rel="alternate" hreflang="[^"]+" href="([^"]+)"/g)].every((x) => x[1].startsWith("https://openpolsia.com/")) && fkLanding.includes('hreflang="x-default" href="https://openpolsia.com/"'));
  // A canonical never carries a query: /mcp?ref=claude is the landing page (/)
  check("homeUrl: a brand site's URL on openpolsia.com, without query or fragment; others as they are", m.homeUrl("https://firmkit.ai/mcp?ref=claude") === "https://openpolsia.com/mcp" && m.homeUrl("https://firmkit.cc") === "https://openpolsia.com/" && m.homeUrl("https://openpolsia.com/claude#x") === "https://openpolsia.com/claude" && m.homeUrl("https://github.com/a?b") === "https://github.com/a?b" && m.homeUrl("https://acme.firmkit.cloud/") === "https://acme.firmkit.cloud/");
  // The one switch: SEO_HOME
  check("IndexNow key: 32 hex characters, served at /<key>.txt", /^[0-9a-f]{32}$/.test(m.SITE_INDEXNOW_KEY) && m.SITE_INDEXNOW_PATH === `/${m.SITE_INDEXNOW_KEY}.txt`);
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
