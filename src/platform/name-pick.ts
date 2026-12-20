// The name picked on /name-check (pages/name-check.ts), on its way to the
// interview: one cookie, set by that page's own button ("Start with this
// name") and by nothing else, sent only to /start/interview, gone in a day.
// Never stored with the account; it goes in the founder's own first message
// to their AI (first-run.ts), which they see before they send it.
//
// An AI reads that message, so a cookie is taken only when it is one domain
// with an ending the page offers: no room for a sentence.

/** The page it comes from (pages/name-check.ts) */
export const NAME_CHECK_PATH = "/name-check";
export const NAME_COOKIE = "op_name";
/** Where the cookie is sent: first-run.ts FIRST_RUN_PATH and its buttons */
export const NAME_COOKIE_PATH = "/start/interview";
/** Letters before the dot, at most (a registry takes 63) */
export const LABEL_MAX = 40;

/** The endings the page checks: the registry's own RDAP service (IANA's list,
 *  data.iana.org/rdap/dns.json; each answers a browser of any site), and our
 *  price a year in cents, without VAT: Cloudflare's + 10%, as the purchase
 *  page gives it. Read on NAME_PRICES_CHECKED with the domain tool; the first
 *  year and every renewal cost the same. The purchase page asks again, so a
 *  price that went up is seen before anyone pays.
 *  Not here: .co and .io (no public RDAP in IANA's list), .nl (SIDN refuses a
 *  second look-up within seconds), .ai and others (one screen is enough). */
export const NAME_ENDINGS: readonly { tld: string; rdap: string; cents: number }[] = [
  { tld: "com", rdap: "https://rdap.verisign.com/com/v1/domain/", cents: 1229 },
  { tld: "net", rdap: "https://rdap.verisign.com/net/v1/domain/", cents: 1305 },
  { tld: "org", rdap: "https://rdap.publicinterestregistry.org/rdap/domain/", cents: 1232 },
  { tld: "shop", rdap: "https://rdap.gmoregistry.net/rdap/domain/", cents: 3322 },
  { tld: "studio", rdap: "https://rdap.identitydigital.services/rdap/domain/", cents: 4422 },
  { tld: "store", rdap: "https://rdap.radix.host/rdap/domain/", cents: 4642 }
];
export const NAME_PRICES_CHECKED = "20 December 2026";

const PICK = new RegExp(`^(?!-)[a-z0-9-]{2,${LABEL_MAX}}(?<!-)\\.(?:${NAME_ENDINGS.map((e) => e.tld).join("|")})$`);

/** The domain they picked, from a Cookie header; null: none, or not one */
export function pickedName(cookieHeader: string | null | undefined): string | null {
  for (const part of (cookieHeader || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0 || part.slice(0, i).trim() !== NAME_COOKIE) continue;
    const v = part.slice(i + 1).trim();
    return PICK.test(v) ? v : null;
  }
  return null;
}
