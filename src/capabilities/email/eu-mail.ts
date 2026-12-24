// EU companies' mail through Resend's EU region (research/eu-region.md, "Mail").
//
// Resend sends each domain's mail from the region the domain was made in
// (POST /domains `region`: us-east-1 by default, eu-west-1 is Ireland), and
// one domain has one region. So:
// - An EU company's own email domains are made in eu-west-1
//   (mail-domain.ts createMailDomain). Ones made before stay in the US until
//   the admin moves them (POST /admin/api/eu-mail-domains: new DKIM keys, so
//   new DNS records).
// - The shared addresses (<slug>@openpolsia.app, <slug>@firmkit.cloud) are
//   on domains in the US region. Their EU twins (hosts.ts: eu.openpolsia.app,
//   eu.firmkit.cloud) are sending domains in eu-west-1: an EU company's mail
//   from its shared address goes out from <slug>@eu.<domain>, Reply-To the
//   shared address (Cloudflare Email Routing receives it, worker.ts email(),
//   and stores it in the company's object). Only the twins RESEND_EU_DOMAINS
//   names, once verified at Resend: empty is today's behaviour, and no
//   region is looked up.
// What this does not change: Resend stores message content, logs and
// webhook payloads in the US whatever the sending region
// (resend.com/docs/dashboard/domains/regions, resend.com/security/gdpr).
// The region decides where mail is routed and sent from, not where it is
// kept. Where it applies: sendMail and reply cards (mail.ts
// sendCompanyEmail), app email (app-mail.ts), newsletters (newsletter.ts),
// forwards and copies to the owner (inbound-mail.ts forwardFrom). Not
// platform mail (noreply@ to founders: the platform's own domains, US
// region), and not the setupEmail test (from the own domain itself).
import { companyRegion, type CompanyRegion } from "../../platform/company-region";
import { COMPANY_MAIL_DOMAINS, euMailDomainOf } from "../../platform/hosts";

/** Resend's EU region (Ireland) */
export const RESEND_EU_REGION = "eu-west-1";

export interface EuMailEnv {
  /** The EU twins verified at Resend, comma-separated (eu.openpolsia.app,eu.firmkit.cloud); empty: off */
  RESEND_EU_DOMAINS?: string;
}

/** The EU twins switched on: those of RESEND_EU_DOMAINS that are a brand's twin. */
export function euTwinsOn(env: EuMailEnv | undefined | null): Set<string> {
  const asked = new Set(
    String(env?.RESEND_EU_DOMAINS || "")
      .toLowerCase()
      .split(/[\s,]+/)
      .filter(Boolean)
  );
  return new Set(COMPANY_MAIL_DOMAINS.map(euMailDomainOf).filter((d) => asked.has(d)));
}

/** The `region` to make a company's email domain in at Resend: eu-west-1
 *  for an EU company, else none (Resend's default, us-east-1). */
export const resendRegionFor = (region: CompanyRegion | null | undefined): string | undefined => (region === "eu" ? RESEND_EU_REGION : undefined);

/** The sender of a company's mail: for an EU company whose address is its
 *  shared one (<slug>@openpolsia.app) and that domain's twin is on, the
 *  twin's address (<slug>@eu.openpolsia.app) with Reply-To the shared one
 *  (it receives) unless one is set; else `identity` as it is. The region is
 *  read only when a twin is on; when it can't be known, as it is (the US
 *  region, as before). */
export async function euSender<T extends { address: string; replyTo: string | null }>(
  env: (EuMailEnv & { DB?: D1Database }) | undefined | null,
  companyId: string | null | undefined,
  slug: string,
  identity: T
): Promise<T> {
  const on = euTwinsOn(env);
  if (!on.size || !env?.DB || !companyId || !slug) return identity;
  const a = identity.address.toLowerCase();
  const at = a.lastIndexOf("@");
  const domain = a.slice(at + 1);
  if (at < 1 || a.slice(0, at) !== slug.toLowerCase() || !COMPANY_MAIL_DOMAINS.includes(domain) || !on.has(euMailDomainOf(domain))) return identity;
  const region = await companyRegion({ DB: env.DB }, companyId).catch(() => null);
  if (region !== "eu") return identity;
  return { ...identity, address: `${a.slice(0, at)}@${euMailDomainOf(domain)}`, replyTo: identity.replyTo ?? a };
}
