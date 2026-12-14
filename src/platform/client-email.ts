// The client's email in the agency model (setupPayments for, a domain's
// registrant "the client": stripe-client-setup.ts, domain-sales.ts). What
// is sent there in the client's name (Stripe's verification link, the
// registrar's confirmation) must land where the client reads it and the
// maker can't: never in a mailbox whose mail comes into OpenPolsia (the
// companies' addresses and email domains, domains bought or connected
// here), and never the maker's own address.
import { PLATFORM_DOMAINS, SITES_DOMAINS, TRIAL_SITES_DOMAIN } from "./hosts";

export const OUTSIDE_MAILBOX = "use an address the client reads outside OpenPolsia (e.g. their personal or existing work email)";

const domainOf = (email: string) => String(email || "").trim().toLowerCase().split("@").pop()!.replace(/\.$/, "");

/** One mailbox, as Gmail delivers it: any case; Gmail and Googlemail
 *  ignore dots and a +tag in the name. */
export function mailboxKey(email: string): string {
  const e = String(email || "").trim().toLowerCase();
  const at = e.lastIndexOf("@");
  if (at <= 0) return e;
  let [name, domain] = [e.slice(0, at), e.slice(at + 1)];
  if (domain === "gmail.com" || domain === "googlemail.com") {
    name = name.split("+")[0].replace(/\./g, "");
    domain = "gmail.com";
  }
  return `${name}@${domain}`;
}
export const sameMailbox = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && mailboxKey(a) === mailboxKey(b);

/** Why mail to this address could come into OpenPolsia (where the
 *  business's people could read it), or null. Our own domains (sites, apps,
 *  trials and their subdomains: <slug>@openpolsia.app), any company's email
 *  domain, any domain bought here, and this company's connected domains.
 *  Fails closed when the tables can't be read. */
export async function inboundMailboxRefusal(db: D1Database, email: string, companyId: string): Promise<string | null> {
  const d = domainOf(email);
  const refuse = `${email} gets its mail through OpenPolsia or a domain run here, where the business's people could read it: ${OUTSIDE_MAILBOX}.`;
  const ours = [...PLATFORM_DOMAINS, ...SITES_DOMAINS, TRIAL_SITES_DOMAIN];
  if (ours.some((o) => d === o || d.endsWith("." + o))) return refuse;
  // A domain or a parent of it here: an email domain (any company's), a
  // domain bought here (its DNS is ours), this company's own connected domains
  const checks: [string, unknown[]][] = [
    [`SELECT 1 AS x FROM mail_domain WHERE ?1 = domain OR ?1 LIKE '%.' || domain LIMIT 1`, [d]],
    [`SELECT 1 AS x FROM domain_registration WHERE state IN ('checkout', 'paid', 'registering', 'registered') AND (?1 = domain OR ?1 LIKE '%.' || domain) LIMIT 1`, [d]],
    // (not one an app added for its users: app-user-domains.ts; their mail isn't the company's)
    [`SELECT 1 AS x FROM custom_domain WHERE company_id = ?2 AND added_by IS NULL AND (hostname = ?1 OR hostname = 'www.' || ?1 OR ?1 LIKE '%.' || hostname) LIMIT 1`, [d, companyId]]
  ];
  for (const [sql, args] of checks) {
    try {
      if (await db.prepare(sql).bind(...args).first()) return refuse;
    } catch (e) {
      // A table this deployment doesn't have yet: nothing of that kind here
      if (/no such table/i.test(String((e as Error)?.message ?? e))) continue;
      return `We couldn't check ${email} just now. Try again in a minute.`;
    }
  }
  return null;
}

/** The address is someone in the company's team, or has an open invite
 *  (members.ts): the person the company will be handed over to. Exact
 *  (any case): the same Google account must take it over. */
export async function inTeamOrInvited(db: D1Database, companyId: string, email: string, now = Date.now()): Promise<boolean> {
  const r = await db
    .prepare(
      `SELECT 1 AS x FROM company_member m JOIN "user" u ON u.id = m.user_id WHERE m.company_id = ?1 AND lower(u.email) = ?2
       UNION SELECT 1 AS x FROM company_invite WHERE company_id = ?1 AND lower(email) = ?2 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?3 LIMIT 1`
    )
    .bind(companyId, email.trim().toLowerCase(), now)
    .first()
    .catch(() => null);
  return !!r;
}
