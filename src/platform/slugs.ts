// Company slugs. A slug is the company's host name label
// (<slug>.openpolsia.app, <app>--<slug>.openpolsia.app, hosts.ts) and its
// email address (<slug>@openpolsia.app), so it is a valid DNS label:
// lowercase letters and digits in words joined by single hyphens. No
// underscore (not allowed in host names: some certificate authorities,
// browsers and mail servers refuse it), no hyphen at the start or end, and
// never "--", which separates the app, the preview token and the slug in
// app hosts (apps.ts, parseAppHost). Slugs made before this (with "_") were
// rewritten by migration 0037_hyphen_slugs.sql.
//
// Nothing is stored under the slug: the company DO, app hosts, files (R2),
// repos (Artifacts), analytics and usage are all keyed by the company id, so
// a slug can change (updateCompany) without moving data.

/** A host name label is at most 63 characters, and the longest one is a
 *  preview host: <app>--preview-<token>--<slug> (apps.ts). With a new app's
 *  name at most MAX_NEW_APP_NAME_LENGTH and the 12-character token:
 *  20 + 2 + 8 + 12 + 2 + 19 = 63. */
export const HOST_LABEL_MAX = 63;
export const PREVIEW_TOKEN_LENGTH = 12;
/** A new app's name (older apps may have up to 30: validAppName) */
export const MAX_NEW_APP_NAME_LENGTH = 20;
/** A slug's longest length (see HOST_LABEL_MAX) */
export const MAX_SLUG_LENGTH = HOST_LABEL_MAX - MAX_NEW_APP_NAME_LENGTH - "--preview---".length - PREVIEW_TOKEN_LENGTH;
/** What the AI may choose with updateCompany */
export const MAX_CHOSEN_SLUG_LENGTH = 15;

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** A slug as hosts and addresses need it (see above). */
export function isValidSlug(slug: string): boolean {
  const s = String(slug || "");
  return s.length >= 1 && s.length <= MAX_SLUG_LENGTH && SLUG_RE.test(s);
}

/** Anything to slug form: lowercase, every run of other characters (an
 *  underscore too) one hyphen, none at the ends, at most `max` characters
 *  (cut at a word boundary when the cut would leave a hyphen). "" when
 *  nothing is left. */
export function toSlug(input: string, max = MAX_SLUG_LENGTH): string {
  return String(input || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/, "");
}

/** The longest host label of an app: its preview host. */
export function previewLabelLength(app: string, slug: string): number {
  return `${app}--preview-${"x".repeat(PREVIEW_TOKEN_LENGTH)}--${slug}`.length;
}

/** A slug that says nothing about the company: co-<8 characters of its id>
 *  (an agent trial's company, mcp-trial.ts: its preview hosts can't look
 *  like any brand or person). */
export function plainCompanySlug(id: string): string {
  return `co-${toSlug(id).replace(/-/g, "").slice(0, 8)}`;
}

/** The slug of a new company: its name in slug form (at most 11
 *  characters), a hyphen and the first 4 characters of its id (so it is
 *  unique), or co-<8 characters of the id> when that would be reserved. */
export function newCompanySlug(name: string, id: string): string {
  const idPart = toSlug(id).replace(/-/g, "");
  const base = toSlug(name, 11) || idPart.slice(0, 8);
  const suffixed = `${base}-${idPart.slice(0, 4)}`;
  return isReservedSlug(suffixed) || !isValidSlug(suffixed) ? `co-${idPart.slice(0, 8)}` : suffixed;
}

// Slugs that no company can have: they belong to OpenPolsia itself
// (noreply@ sends the domain emails, monitor@ the reports) or are addresses
// people trust by convention (postmaster, abuse, ...).
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "noreply",
  "no-reply",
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
  // 15 Dec 2026: both brands, sign-in and connection words, and mail
  // addresses servers and people trust (a company that had one keeps it)
  "firmkit",
  "login",
  "signin",
  "auth",
  "oauth",
  "mcp",
  "account",
  "accounts",
  "mailer-daemon",
  "dmarc",
  // eu.openpolsia.app and eu.firmkit.cloud: EU companies' sending domains (hosts.ts EU_MAIL_LABEL)
  "eu",
]);

export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(String(slug || "").trim().toLowerCase().replace(/_/g, "-"));
}
