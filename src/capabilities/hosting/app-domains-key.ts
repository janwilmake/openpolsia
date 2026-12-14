// An app's own users bring their own domain ("domains": true in
// openpolsia.json): the app gets env.CLOUDFLARE_API_TOKEN and
// env.CLOUDFLARE_ZONE_ID, placeholders like email's RESEND_KEY (app-mail.ts)
// and AI's OPENAI_API_KEY (app-ai-api.ts), and calls Cloudflare's own
// custom_hostnames API with them, unchanged. AppGateway, which every fetch
// of an app goes through, answers a call to api.cloudflare.com that carries
// the placeholder token itself, for the app its props name
// (app-user-domains.ts, in the second part: only this check is here). A
// call with any other token (the founder's own) is a normal fetch.

/** env.CLOUDFLARE_API_TOKEN of an app with "domains": no secret, worth
 *  nothing outside AppGateway */
export const APP_DOMAINS_TOKEN = "firmkit-app-domains";
/** env.CLOUDFLARE_ZONE_ID of an app with "domains": the only zone the
 *  placeholder token is answered for */
export const APP_DOMAINS_ZONE = "firmkit-app-users";
/** The env names "domains" sets (a secret or var of these names can't be
 *  listed next to it) */
export const DOMAINS_ENV_NAMES = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ZONE_ID"];

/** The env of an app with "domains": true */
export const domainsEnv = (): Record<string, string> => ({ CLOUDFLARE_API_TOKEN: APP_DOMAINS_TOKEN, CLOUDFLARE_ZONE_ID: APP_DOMAINS_ZONE });

/** A call to Cloudflare's API with the placeholder token (as a Bearer token,
 *  or as X-Auth-Key): answered by AppGateway, never sent on. */
export function isAppDomainsRequest(request: Request): boolean {
  let host: string;
  try {
    host = new URL(request.url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  if (host !== "api.cloudflare.com") return false;
  const bearer = /^bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") || "")?.[1];
  return bearer === APP_DOMAINS_TOKEN || (request.headers.get("x-auth-key") || "").trim() === APP_DOMAINS_TOKEN;
}
