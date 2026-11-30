// Company slugs that no company can have: a slug is also the company's email
// address (<slug>@openpolsia.com) and subdomain, and these belong to
// OpenPolsia itself (noreply@ sends the domain emails, monitor@ the reports)
// or are addresses people trust by convention (postmaster, abuse, ...).

export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "noreply",
  "no_reply",
  "monitor",
  "admin",
  "support",
  "postmaster",
  "abuse",
  "hostmaster",
  "webmaster",
  "security",
  "billing",
  "help",
  "info",
  "hello",
  "team",
  "root",
  "www",
  "mail",
  "api",
  "app",
  "dashboard",
  "status",
  "fallback",
  "site",
  "openpolsia",
  "polsia",
  // stripe.openpolsia.com is OpenPolsia's Stripe API for companies (stripe-proxy.ts)
  "stripe",
]);

export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(String(slug || "").trim().toLowerCase());
}
