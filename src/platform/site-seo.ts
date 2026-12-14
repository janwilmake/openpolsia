// Search engines on OpenPolsia's own site (founders' apps: app-seo.ts).
// openpolsia.com is the address that ranks (Search Console, Dec 2026), so
// every public page on every brand host (openpolsia.com, firmkit.ai,
// firmkit.cc) names its openpolsia.com address as the original: the
// canonical link, og:url, the hreflang alternates and the JSON-LD urls. The
// text around them stays in the host's brand (brandText). The sitemap,
// robots.txt's Sitemap line and IndexNow name SEO_HOME too (guides.ts,
// site-pages.ts).
//
// One switch: SEO_HOME. Set it to "https://firmkit.ai" and every host names
// firmkit.ai instead.

import { ALL_BRANDS, brandText, siteHostsOf, type Brand } from "./brand";

/** Where search engines are told our public pages are, on every host */
export const SEO_HOME = "https://openpolsia.com";

/** The site's IndexNow key: public by design (served at /<key>.txt on the
 *  brand sites, worker.ts), not a secret. Bing, Yandex and the others read
 *  it to check that a submission is ours. */
export const SITE_INDEXNOW_KEY = "49b226fe0bb947dac39704a426713155";
export const SITE_INDEXNOW_PATH = `/${SITE_INDEXNOW_KEY}.txt`;

const HOSTS = ALL_BRANDS.flatMap(siteHostsOf)
  .map((h) => h.replace(/\./g, "\\."))
  .join("|");
/** A URL on a brand's site: its path (query and fragment dropped) */
const SITE_URL = new RegExp(`^https://(?:${HOSTS})(/[^?#]*)?(?:[?#].*)?$`);

/** A URL on any brand's site as its SEO_HOME address, without query or
 *  fragment; any other URL as it is. */
export function homeUrl(u: string): string {
  const m = u.match(SITE_URL);
  return m ? SEO_HOME + (m[1] || "/") : u;
}

/** A public page's addresses for search engines on SEO_HOME: the canonical
 *  and hreflang links, og:url and the JSON-LD urls (url, @id, item,
 *  mainEntityOfPage). A page without a canonical link gets one, for `path`.
 *  Other links and text are left as they are. */
export function seoAddresses(html: string, path: string): string {
  let out = html
    .replace(/<link\b[^>]*\brel="(?:canonical|alternate)"[^>]*>/g, (tag) => tag.replace(/\bhref="([^"]*)"/, (_, u: string) => `href="${homeUrl(u)}"`))
    .replace(/(<meta property="og:url" content=")([^"]*)"/g, (_, a: string, u: string) => `${a}${homeUrl(u)}"`)
    .replace(/(<script type="application\/ld\+json">)([\s\S]*?)(<\/script>)/g, (_, a: string, json: string, b: string) =>
      a + json.replace(/"(url|@id|item|mainEntityOfPage)":"(https:\/\/[^"]*)"/g, (__, k: string, u: string) => `"${k}":"${homeUrl(u)}"`) + b
    );
  if (!/<link\b[^>]*\brel="canonical"/.test(out)) out = out.replace(/<\/head>/i, `  <link rel="canonical" href="${homeUrl(SEO_HOME + path)}" />\n</head>`);
  return out;
}

/** A public page of ours as served: in the host's brand (brandText), its
 *  addresses for search engines on SEO_HOME. */
export function sitePage(html: string, brand: Brand, path: string): string {
  return seoAddresses(brandText(html, brand), path);
}
