// Host names: whose they are and how they are written. Apart from
// domains.ts, which serving an app doesn't need (check:app-part).
import { SITES_DOMAIN, onPlatformDomain, onSitesDomain } from "../../platform/hosts";
import type { Env } from "../../platform/types";
import type { CustomDomainRow, DomainTarget } from "./domains";

export const MAX_HOSTNAME_LENGTH = 253;

/** Hosts that belong to OpenPolsia itself, never a company's own domain:
 *  openpolsia.com (the platform) and openpolsia.app (the companies'
 *  OpenPolsia addresses, hosts.ts), wrangler dev and workers.dev. */
export function isPlatformHost(hostname: string, env: Env): boolean {
  const h = hostname.toLowerCase();
  if (onPlatformDomain(h) || onSitesDomain(h)) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h === "127.0.0.1" || h === "[::1]") return true;
  if (h.endsWith(".workers.dev")) return true;
  try {
    if (env.BETTER_AUTH_URL && new URL(env.BETTER_AUTH_URL).hostname.toLowerCase() === h) return true;
  } catch {}
  return false;
}

/** Normalize what a founder typed ("https://www.MyBusiness.com/") into a
 *  hostname and check that it looks like a real domain. Returns the
 *  hostname, or an error message.
 *  underscore: also "_" in a label (never the TLD), for routing a host a
 *  visitor reached (edge-forward.ts): browsers and Cloudflare serve
 *  owner_repo.example.com, while a name a founder registers stays strict. */
export function normalizeHostname(input: unknown, opts: { underscore?: boolean } = {}): { hostname: string } | { error: string } {
  if (typeof input !== "string") return { error: "Enter a domain, for example www.mybusiness.com." };
  let h = input.trim().toLowerCase();
  h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//, ""); // scheme
  h = h.split(/[/?#]/)[0]; // path, query, fragment
  h = h.replace(/\.$/, ""); // trailing dot
  if (!h) return { error: "Enter a domain, for example www.mybusiness.com." };
  if (h.length > MAX_HOSTNAME_LENGTH) return { error: "That domain is too long." };
  if (/[@:\s*]/.test(h)) return { error: "Enter one domain only (no spaces, @ or :), for example www.mybusiness.com." };
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes("[")) return { error: "IP addresses can't be used, enter a domain name." };
  const labels = h.split(".");
  if (labels.length < 2) return { error: "Enter a full domain, for example www.mybusiness.com." };
  for (const l of labels) {
    const ok = opts.underscore ? /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/ : /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
    if (!ok.test(l)) {
      return { error: "That doesn't look like a valid domain. Use letters, numbers, dots and hyphens." };
    }
  }
  const tld = labels[labels.length - 1];
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld)) return { error: "That doesn't look like a valid domain." };
  // OpenPolsia's own (hosts.ts): never a founder's domain, "*" zone
  // (domain-wildcard.ts) or email domain (mail-domain.ts)
  if (onSitesDomain(h)) return { error: `Your website already runs on ${SITES_DOMAIN}. Enter a domain you own.` };
  if (onPlatformDomain(h)) return { error: "That's OpenPolsia's own domain. Enter a domain you own." };
  if (["localhost", "local", "internal", "test", "example", "invalid", "onion"].includes(tld) || h.endsWith(".workers.dev")) {
    return { error: "Enter a public domain you own." };
  }
  return { hostname: h };
}

/** Cloudflare hostname statuses where the website is served. Cloudflare
 *  serves the HTTP certificate token from its edge itself, so pending
 *  hostnames don't need the worker for validation; serving them anyway
 *  means the site works as soon as Cloudflare routes the traffic. */
const SERVE_STATUSES = new Set(["active", "pending", "active_redeploying", "provisioned", "pending_provisioned"]);

/** Serve only proven, created hostnames in a live (or about to be live)
 *  state; never an app's users' hostname that is switched off and waits
 *  for its release (ADDED_BY_APP_OFF). */
export function isServable(row: Pick<CustomDomainRow, "verified_at" | "cf_id" | "status"> & { added_by?: string | null }): boolean {
  return !!row.verified_at && !!row.cf_id && !!row.status && SERVE_STATUSES.has(row.status) && row.added_by !== "app-off";
}

/** The app and environment a domain row serves. */
export function targetOf(row: Pick<CustomDomainRow, "app_name" | "env">): DomainTarget {
  return { app: row.app_name, env: row.env === "preview" ? "preview" : "production" };
}

/** custom_domain.added_by of a hostname an app added for one of its own
 *  users (app-user-domains.ts, migration 0146) */
export const ADDED_BY_APP = "app";
/** ... switched off (its app purged, its company deleted, the admin): not
 *  served or billed; app-user-domains.ts releases it, a batch at a time */
export const ADDED_BY_APP_OFF = "app-off";

/** SQL: a custom_domain row the founder connected, not one an app added for
 *  its users (those are the app's own: never a main address, never in the
 *  founder's domain flows). `t`: the table's alias, e.g. "d." */
export const FOUNDER_ROW = (t = "") => `${t}added_by IS NULL`;
