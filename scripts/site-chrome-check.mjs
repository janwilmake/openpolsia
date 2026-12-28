// The site's one header and one footer (src/platform/pages/site-chrome.ts):
//   node scripts/site-chrome-check.mjs     (npm run check:site-chrome)
// Fails when
// - a page's code writes a <header> or <footer> of its own (only
//   site-chrome.ts does, plus the few listed in OWN with why),
// - a static page of public/ lacks the header and footer markers, or still
//   has a header, nav or footer of its own (the hashed terms and privacy
//   texts excepted: LEGAL),
// - a public page as served (the landing page in every language, pricing,
//   the info pages, every guide page) hasn't exactly one site header and one
//   site footer, the footer's sections not the same in the same order, or
//   the header's links not the same in the same order,
// - Firmkit's home page, in a language, doesn't say in its footer which
//   company runs it, or with other details than entity.ts, the DPA and the
//   terms have.
import { build } from "esbuild";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
const check = (name, ok, detail) => {
  if (ok) console.log("ok   " + name);
  else {
    failures++;
    console.log("FAIL " + name + (detail ? "\n     " + detail : ""));
  }
};

// ---------- No header or footer of its own in the code ----------

/** Tags that are not the site's header or footer: [file, the tag's start, why] */
const OWN = [
  ["src/platform/pages/account-nav.ts", '<header class="opn">', "the signed-in pages' app menu (Companies, Billing, Approvals, the person)"],
  ["src/platform/pages/start-pages.ts", "<header>", "the start flow, sign-in step and the AI's consent page: a step, its brand and language only, no way out mid-step"],
  ["src/platform/pages/site-kit.ts", '<header class="hero"', "a page's hero, inside <main>"],
  ["src/platform/pages/blog.ts", '<header class="blog-head">', "a post's title block, inside <main>"],
  ["src/platform/pages/info-pages.ts", '<header class="doc-head">', "a document's title, inside <main>"]
];

const files = (dir, ext) =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p, ext) : n.endsWith(ext) ? [p] : [];
  });

{
  const strays = [];
  for (const f of files(join(root, "src"), ".ts")) {
    const rel = relative(root, f);
    if (rel === "src/platform/pages/site-chrome.ts") continue;
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/<(header|footer)\b[^>$]*>?/g)) {
      const at = text.slice(m.index, m.index + 40);
      if (!OWN.some(([file, tag]) => file === rel && at.startsWith(tag))) strays.push(`${rel}: ${at.split("\n")[0]}`);
    }
  }
  check("no page's code writes a <header> or <footer> of its own (site-chrome.ts siteHeader/siteFooter, or OWN with why)", strays.length === 0, strays.join("\n     "));
  for (const [file, tag] of OWN) check(`OWN still needed: ${file} ${tag}`, readFileSync(join(root, file), "utf8").includes(tag));
}

// ---------- The static pages of public/ ----------

/** Hashed as written (terms-versions.ts): their old header and footer stay in
 *  the file, never shown (info-pages.ts serves the text between them) */
const LEGAL = /^(terms|privacy)(-[\w-]+)?\.html$/;
{
  for (const n of readdirSync(join(root, "public")).filter((n) => n.endsWith(".html"))) {
    const html = readFileSync(join(root, "public", n), "utf8");
    if (LEGAL.test(n)) {
      check(`public/${n}: hashed legal text, its old header and footer where info-pages.ts cuts`, html.includes('<div class="header">') && html.includes('<hr class="divider" />'));
      continue;
    }
    const one = (s) => html.split(s).length === 2;
    check(`public/${n}: the site's header and footer by their markers, none of its own`, one("<!--site:header-->") && one("<!--site:footer-->") && !/<(header|footer|nav)[\s>]/.test(html) && !html.includes('class="header"') && !html.includes('class="footer"'));
  }
}

// ---------- Every public page as served ----------

const dir = mkdtempSync(join(tmpdir(), "op-chrome-"));
const entry = join(dir, "entry.ts");
const src = (p) => JSON.stringify(join(root, p));
writeFileSync(
  entry,
  [
    `export { FOOTER_SECTIONS, HEADER_LINKS, withSiteChrome } from ${src("src/platform/pages/site-chrome.ts")};`,
    `export { GUIDE_PAGES } from ${src("src/platform/pages/guides.ts")};`,
    `export { landingHTML, landingServer } from ${src("src/platform/pages/landing.ts")};`,
    `export { inSiteLook, INFO_PAGES } from ${src("src/platform/pages/info-pages.ts")};`,
    `export { LANG_CODES } from ${src("src/platform/strings/index.ts")};`,
    `export { brandText, BRANDS } from ${src("src/platform/brand.ts")};`,
    `export { BV } from ${src("src/platform/entity.ts")};`,
    `export { default as mcp } from ${src("public/mcp.html")};`,
    `export { default as pricing } from ${src("public/pricing.html")};`,
    ...Object.entries({ "/terms": "terms", "/privacy": "privacy", "/security": "security", "/dpa": "dpa", "/domain-data": "domain-data", "/docs": "docs", "/docs/google-workspace-mail": "docs-google-workspace-mail", "/docs/microsoft-365-mail": "docs-microsoft-365-mail" }).map(
      ([, f], i) => `export { default as info${i} } from ${src(`public/${f}.html`)};`
    )
  ].join("\n")
);
await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "neutral", external: ["*/late-part"], outfile: join(dir, "out.mjs"), logLevel: "error", loader: { ".html": "text", ".md": "text", ".txt": "text", ".png": "binary", ".webp": "binary", ".wasm": "binary" } });
const m = await import(pathToFileURL(join(dir, "out.mjs")).href);
rmSync(dir, { recursive: true, force: true });

const INFO_FILES = ["/terms", "/privacy", "/security", "/dpa", "/domain-data", "/docs", "/docs/google-workspace-mail", "/docs/microsoft-365-mail"];
check("every info page is checked here", INFO_FILES.every((p) => m.INFO_PAGES[p]) && Object.keys(m.INFO_PAGES).length === INFO_FILES.length);
const pages = {
  ...Object.fromEntries(m.LANG_CODES.map((l) => [`landing (${l})`, m.landingHTML(m.mcp, l)])),
  "/pricing": m.withSiteChrome(m.pricing, { path: "/pricing" }),
  ...Object.fromEntries(INFO_FILES.map((p, i) => [p, m.inSiteLook(m[`info${i}`], p, m.INFO_PAGES[p])])),
  ...m.GUIDE_PAGES
};

const sections = (html) => [...(html.match(/<footer class="sf[^"]*">([\s\S]*?)<\/footer>/)?.[1] ?? "").matchAll(/<h4>([^<]*)<\/h4>/g)].map((x) => x[1]);
const headerLinks = (html) => [...(html.match(/<nav class="sh-links"[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? "").matchAll(/href="([^"]*)"/g)].map((x) => x[1]);
const want = m.FOOTER_SECTIONS.join(" | ");
const wantLinks = m.HEADER_LINKS.map((l) => l.path).join(" | ");
const bad = { header: [], footer: [], sections: [], links: [] };
for (const [path, html] of Object.entries(pages)) {
  const count = (re) => (html.match(re) || []).length;
  if (count(/<header class="sh[ "]/g) !== 1 || count(/<header[\s>]/g) - count(/<header class="(hero|blog-head|doc-head)"/g) !== 1) bad.header.push(path);
  if (count(/<footer class="sf[ "]/g) !== 1 || count(/<footer[\s>]/g) !== 1) bad.footer.push(path);
  if (sections(html).join(" | ") !== want) bad.sections.push(`${path}: ${sections(html).join(" | ")}`);
  if (headerLinks(html).join(" | ") !== wantLinks) bad.links.push(`${path}: ${headerLinks(html).join(" | ")}`);
}
const n = Object.keys(pages).length;
check(`${n} public pages: one site header each, no other`, bad.header.length === 0, bad.header.join(", "));
check(`${n} public pages: one site footer each, no other`, bad.footer.length === 0, bad.footer.join(", "));
check(`${n} public pages: the footer's sections, in this order: ${want}`, bad.sections.length === 0, bad.sections.join("\n     "));
check(`${n} public pages: the header's links, in this order: ${wantLinks}`, bad.links.length === 0, bad.links.join("\n     "));
// On firmkit.ai: Firmkit in the header and footer (brandText, as the worker serves it)
{
  const fk = m.brandText(pages["/pricing"], m.BRANDS.firmkit);
  check("firmkit.ai: the header and footer name Firmkit", /<a class="sh-brand" href="\/">[\s\S]*?<\/svg>Firmkit<\/a>/.test(fk) && /<a class="sf-logo" href="\/">[\s\S]*?<\/svg>Firmkit<\/a>/.test(fk) && !/<header class="sh">[\s\S]*Open ?Polsia[\s\S]*<\/header>/.test(fk.match(/<header class="sh">[\s\S]*?<\/header>/)[0]));
}
// The landing page's header in its language, with the language menu
{
  const nl = pages["landing (nl)"].match(/<header class="sh">[\s\S]*?<\/header>/)?.[0] ?? "";
  check("landing (nl): the header's labels in Dutch, the language menu in it", nl.includes(">Voor teams<") && nl.includes(">Prijzen<") && nl.includes(">Inloggen<") && nl.includes('class="lang"'));
}

// Which company runs Firmkit, on its home page (firmkit.ai and firmkit.cc, as
// the worker serves it), in every language; OpenPolsia's stays without
{
  const serve = m.landingServer(m.mcp);
  const page = (host, l) => serve(new Request(`https://${host}/`), new URL(`https://${host}/`), l, true).text();
  const lines = (html) => [...html.matchAll(/<p class="sf-by"[^>]*>([^<]*)<\/p>/g)].map((x) => x[1]);
  const [address, country] = [m.BV.address.replace(/, the Netherlands$/, ""), { en: "the Netherlands", nl: "Nederland", de: "Niederlande", fr: "Pays-Bas", es: "Países Bajos", "pt-br": "Países Baixos" }];
  const seen = new Set();
  for (const l of m.LANG_CODES) {
    for (const host of ["firmkit.ai", "firmkit.cc"]) {
      const html = await page(host, l);
      const [line, ...more] = lines(html);
      check(`${host} home (${l}): the footer says once who runs Firmkit, with the company's details`, more.length === 0 && !!line && line.startsWith("Firmkit ") && line.endsWith(` ${m.BV.name}, ${address}, ${country[l]} (KvK ${m.BV.kvk})`) && html.indexOf('class="sf-by"') > html.indexOf('<footer class="sf">') && html.indexOf('class="sf-by"') < html.indexOf("</footer>"), line);
      seen.add(line);
    }
    check(`openpolsia.com home (${l}): without that line`, lines(await page("openpolsia.com", l)).length === 0);
  }
  check("home: the line in each language is its own", seen.size === m.LANG_CODES.length);
  // As the booking page of Firmkit's own company has it (an app, not in this repo)
  check("home (en): word for word the booking page's line", seen.has("Firmkit is run by Wilmake B.V., Herengracht 161, 1015 BJ Amsterdam, the Netherlands (KvK 42216559)"));
  for (const f of ["dpa", "terms", "privacy"]) check(`public/${f}.html: the same company, address and KvK number`, readFileSync(join(root, `public/${f}.html`), "utf8").includes(`${m.BV.name}, ${m.BV.address}. KvK ${m.BV.kvk}`));
}

console.log(failures ? `\n${failures} failed` : "\nall ok");
process.exit(failures ? 1 : 0);
