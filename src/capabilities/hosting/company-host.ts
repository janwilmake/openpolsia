// Which app an address is: its name taken apart, then the company and its
// domains (host-lookup.ts). Part of what serves apps (check:app-part).
import { appsBrandOf, DEFAULT_BRAND } from "../../platform/brand";
import { LOCAL_SITES_DOMAIN, onTrialSitesDomain, siteHostOf, siteLabel, trialSiteLabel } from "../../platform/hosts";
import { isValidSlug } from "../../platform/slugs";
import type { Env } from "../../platform/types";
import { isPlatformHost, isServable, targetOf } from "../domains/hostname";
import { aliasRedirect, catchallTarget } from "../domains/host-routes";
import { seoTarget } from "./app-seo";
import { MAIN_APP, page, type AppEnv, type AppTarget } from "./app-serve";
import { factsRegion, hostFacts, trialHostState, type AskHost } from "./host-lookup";

/** Lowercase letters, digits and single hyphens, 2-30 characters, no "--"
 *  (that separates app, environment and company in the host name). A new
 *  app's name is at most MAX_NEW_APP_NAME_LENGTH (slugs.ts), so its preview
 *  host stays within a host name label's 63 characters; older apps keep
 *  their names. */
export function validAppName(name: string): boolean {
  return /^[a-z0-9-]{2,30}$/.test(name) && !name.includes("--") && !name.startsWith("-") && !name.endsWith("-");
}

export interface AppHost {
  app: string;
  env: AppEnv;
  slug: string;
  /** Preview only: the secret part of the preview host */
  token?: string;
  /** On the trials' firmkit.dev (hosts.ts TRIAL_SITES_DOMAIN): a preview of
   *  an unclaimed agent trial, or nothing */
  trialDomain?: true;
}

/** <app>--<slug>.openpolsia.app or <app>--preview-<token>--<slug>.openpolsia.app
 *  (the same on firmkit.cloud, and .localhost.localhost for wrangler dev:
 *  hosts.ts siteLabel). App names and slugs have
 *  single hyphens only, never "--", so the parts split cleanly. The same
 *  names on openpolsia.com are no app host (hosts.ts). */
export function parseAppHost(hostname: string): AppHost | null {
  return parseAppLabel(siteLabel(hostname));
}

/** <app>--preview-<token>--<slug>.firmkit.dev: an agent trial's preview
 *  (only previews: any other name there is no app host). */
export function parseTrialAppHost(hostname: string): AppHost | null {
  const host = parseAppLabel(trialSiteLabel(hostname));
  return host && host.env === "preview" ? { ...host, trialDomain: true } : null;
}

function parseAppLabel(label: string | null): AppHost | null {
  if (!label || !label.includes("--")) return null;
  const parts = label.split("--");
  let host: AppHost;
  if (parts.length === 2) host = { app: parts[0], slug: parts[1], env: "production" };
  else if (parts.length === 3 && /^preview-[a-z0-9]{8,32}$/.test(parts[1])) {
    host = { app: parts[0], slug: parts[2], env: "preview", token: parts[1].slice("preview-".length) };
  } else return null;
  if (!validAppName(host.app) || !isValidSlug(host.slug)) return null;
  return host;
}

/** Worker side: an <app>--<slug> host to a target, or a redirect (the main
 *  app's production lives on the subdomain itself), or a 404 page. A host
 *  on firmkit.dev (parseTrialAppHost) serves only an unclaimed trial's
 *  preview. */
export async function resolveAppHost(request: Request, env: Env, host: AppHost, ask: AskHost = (by, value) => hostFacts(env.DB, by, value)): Promise<AppTarget | Response> {
  const { company, trial: unclaimed, own } = await ask("slug", host.slug);
  if (!company) return page(404, "App not found", "There is no app at this address.");
  // An agent trial nobody claimed: previews on firmkit.dev only;
  // firmkit.dev: nothing else
  const trialState = trialHostState(unclaimed, host.env, !!host.trialDomain);
  if (trialState === "no") return page(404, "App not found", "There is no app at this address.");
  // An active own domain is the app's only address: the edge sends
  // visitors there (a preview only after its token was checked, see
  // AppEdge.serve); kept with the target like any host
  const ownHost = own[host.app]?.[host.env];
  if (host.app === MAIN_APP && host.env === "production" && !ownHost) {
    const u = new URL(request.url);
    // On the apps domain it was asked on (site--acme.firmkit.cloud: acme.firmkit.cloud)
    const base = u.hostname.endsWith("." + LOCAL_SITES_DOMAIN)
      ? `${u.protocol}//${host.slug}.${LOCAL_SITES_DOMAIN}${u.port ? ":" + u.port : ""}`
      : `https://${siteHostOf(host.slug, (appsBrandOf(u.hostname) || DEFAULT_BRAND).appsDomain)}`;
    return Response.redirect(base + u.pathname + u.search, 301);
  }
  const hostname = new URL(request.url).hostname;
  // A preview of an unclaimed agent trial: its guard (app-edge.ts)
  const trial = trialState === "guard";
  return {
    companyId: company.id,
    ...targetRegion(company),
    slug: host.slug,
    app: host.app,
    env: host.env,
    token: host.token,
    via: "app-host",
    ...(ownHost ? { ownHost } : {}),
    ...(trial ? { trial: true as const } : {}),
    // Search engines: its one address, or noindex (app-seo.ts)
    ...seoTarget(company, hostname, `${host.app}--${host.slug}`, host.env, ownHost)
  };
}

/** AppTarget.region: only when the row was read with it (app-copies.ts
 *  nearOn: not known is no copies near visitors). */
function targetRegion(company: Parameters<typeof factsRegion>[0]): Pick<AppTarget, "region"> {
  const region = factsRegion(company);
  return region === undefined ? {} : { region };
}

/**
 * Which app of which company a public host name serves, or null when it
 * isn't a company host. Every company and app request is resolved here to
 * (company, app, env) (kept for a few seconds per isolate, see
 * AppEdge.target) and then served at the edge (app-edge.ts):
 * - <slug>.openpolsia.app: the main app (the website), live
 * - <app>--<slug>.openpolsia.app, <app>--preview-<token>--<slug>...: see apps.ts
 * - a custom domain: the app and environment it was connected for
 * An openpolsia.app address whose app environment has an active own domain
 * carries it (ownHost): the edge sends visitors there (app-address.ts).
 * Hosts on openpolsia.com are never company hosts (null; worker.ts answers
 * 404 for the ones that aren't OpenPolsia's own, see hosts.ts).
 * (<slug>-repos.openpolsia.com, the raw host, is handled before this:
 * see repos-host.ts)
 */
export async function resolveCompanyHost(request: Request, env: Env, hostname: string, ask: AskHost = (by, value) => hostFacts(env.DB, by, value)): Promise<AppTarget | Response | null> {
  // The trials' firmkit.dev (hosts.ts TRIAL_SITES_DOMAIN): an unclaimed
  // agent trial's previews only; the apex and every other name: 404
  if (onTrialSitesDomain(hostname)) {
    const trialHost = parseTrialAppHost(hostname);
    return trialHost ? resolveAppHost(request, env, trialHost, ask) : new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  const appHost = parseAppHost(hostname);
  if (appHost) return resolveAppHost(request, env, appHost, ask);

  const label = siteLabel(hostname);
  if (label && label !== "www") {
    const { company, trial, own } = await ask("slug", label);
    if (!company) return new Response("Company not found", { status: 404 });
    // An agent trial nobody claimed has no live website (mcp-trial.ts)
    if (trialHostState(trial, "production") !== "ok") return new Response("Company not found", { status: 404 });
    // The website on an active own domain: its only address (AppEdge.serve redirects)
    const ownHost = own[MAIN_APP]?.production;
    return {
      companyId: company.id,
      ...targetRegion(company),
      slug: company.slug,
      app: MAIN_APP,
      env: "production",
      via: "subdomain",
      ...(ownHost ? { ownHost } : {}),
      // Search engines: its one address, or noindex (app-seo.ts)
      ...seoTarget(company, hostname, company.slug, "production", ownHost)
    };
  }

  // Custom domains (Cloudflare for SaaS, see domains.ts): any other hostname
  // is a company's own domain, or unknown
  if (!isPlatformHost(hostname, env)) {
    const { domain, company, trial, own } = await ask("hostname", hostname.toLowerCase());
    // A bare domain of a www address, or www of a bare one: visitors go on
    // to it (domain_alias, see domain-setup.ts)
    if (!domain || !isServable(domain)) {
      const redirect = await aliasRedirect(env, hostname, new URL(request.url));
      if (redirect) return redirect;
    }
    // No address assigned explicitly (one that isn't live yet still wins):
    // the catch-all of its domain, one level deep (domain-catchall.ts)
    if (!domain) {
      const c = await catchallTarget(env.DB, hostname);
      if (c) {
        const { company, trial } = await ask("id", c.companyId);
        if (!company || trialHostState(trial, "production") !== "ok") return new Response("Not found", { status: 404 });
        return { companyId: company.id, ...targetRegion(company), slug: company.slug, app: c.app, env: c.env, via: "custom-domain", ...seoTarget(company, hostname, "", c.env, hostname) };
      }
    }
    if (!domain || !isServable(domain)) return new Response("Not found", { status: 404 });
    if (!company) return new Response("Not found", { status: 404 });
    const t = targetOf(domain);
    // An agent trial nobody claimed has no own domain to serve (mcp-trial.ts)
    if (trialHostState(trial, "production") !== "ok") return new Response("Not found", { status: 404 });
    // The own domain is the app's canonical address itself; another address
    // of the same app (it serves it too, no redirect: a POST to an API host
    // keeps working) names the app's main address as canonical, once that
    // one is active; a preview domain: noindex
    // A hostname an app added for one of its own users (app-user-domains.ts)
    // is its own canonical address: the app's main one is someone else's
    const main = domain.is_primary || domain.added_by ? null : own[t.app]?.[t.env];
    // x and www.x: a page load on the one that isn't main goes on to the
    // main one (AppEdge.serve, as from an openpolsia.app address: GET and
    // HEAD navigations, 301, never cached: the main one can flip); every
    // other request is served here
    // An address that moved into an app with a main address of its own
    // keeps the redirect it had to its twin (to_twin: domain-manage.ts
    // applyDomainMove), while that twin is a live address of the app; never
    // from the address that stands in as main (the marked one not live):
    // its twin goes on to it, so the two would send page loads round
    const twin =
      main && (main === "www." + hostname || hostname === "www." + main) ? main : (!domain.is_primary && !domain.added_by && main !== hostname && domain.to_twin === 1 && domain.twin) || null;
    return {
      companyId: company.id,
      ...targetRegion(company),
      slug: company.slug,
      app: t.app,
      env: t.env,
      via: "custom-domain",
      ...(twin ? { ownHost: twin, twin: true as const } : {}),
      ...(domain.added_by ? { usersDomain: true as const } : {}),
      ...seoTarget(company, hostname, "", t.env, main || hostname)
    };
  }
  return null;
}
