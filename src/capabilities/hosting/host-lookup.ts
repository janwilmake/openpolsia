// What D1 knows about the company behind an address, in one trip: a visit to
// a server that doesn't have the address in memory waits for it (worker.ts
// resolveCompanyHost, apps.ts resolveAppHost).
import { isDbTrouble } from "../../platform/db-retry";
import type { CustomDomainRow } from "../domains/domains";
import { isServable } from "../domains/hostname";
import { ACTIVE_DOMAINS_SQL, activeOwnDomains, ownDomainsOf, type DomainLike, type OwnDomains } from "./app-address";
import { COMPANY_SEO_COLUMNS } from "./app-seo";
import type { AppEnv } from "./app-serve";
import type { CompanyRegion } from "../../platform/company-region";

/** An agent trial nobody claimed yet (agent_trial, migrations/0061);
 *  expired: past its end but not deleted yet (the hourly expiry) */
type Trial = "open" | "expired" | "none";

export interface HostFacts {
  /** region: company.region (company-region.ts), for copies near visitors
   *  (app-copies.ts nearOn: never for an EU company) */
  company: { id: string; slug: string; region?: string | null; brand?: string | null } | null;
  trial: Trial;
  /** Its active own domains */
  own: OwnDomains;
  /** The address's own row, asked by hostname */
  domain: CustomDomainRow | null;
}

/** How an address is looked up (company-host.ts): hostFacts, or near the
 *  visitor (host-near.ts) */
export type AskHost = (by: keyof typeof COMPANY, value: string) => Promise<HostFacts>;

/** The company's id, by what the address has: ?1 */
const COMPANY = {
  id: `?1`,
  slug: `(SELECT id FROM "company" WHERE slug = ?1)`,
  hostname: `(SELECT company_id FROM custom_domain WHERE hostname = ?1)`
};
const companySql = (id: string) => `SELECT id, slug, region, ${COMPANY_SEO_COLUMNS} FROM "company" WHERE id = ${id}`;
const trialSql = (id: string) => `SELECT expires_at FROM agent_trial WHERE company_id = ${id} AND claimed_at IS NULL AND ended_at IS NULL`;
/** The address's row, with its twin (x <-> www.x) when that one is a live
 *  address of the same app environment (twin: where to_twin sends
 *  page loads, company-host.ts; live: its status active or
 *  active_redeploying, as app-address.ts LIVE_STATUSES, and its certificate
 *  active). Short: every server starts with it. */
const DOMAIN_SQL = `SELECT d.*,(SELECT t.hostname FROM custom_domain t WHERE t.company_id=d.company_id AND t.app_name IS d.app_name AND t.env=d.env AND(t.hostname='www.'||d.hostname OR d.hostname='www.'||t.hostname)AND t.status LIKE'active%'AND t.ssl_status='active'AND t.added_by IS NULL)twin FROM custom_domain d WHERE d.hostname=?1`;
/** The same before migration 0146 (no added_by yet: every row the founder's) */
const DOMAIN_SQL_0145 = DOMAIN_SQL.replace("AND t.added_by IS NULL", "");
const noColumn = (e: unknown) => /no such column/i.test(String(e));

const trialOf = (row: { expires_at: string } | null | undefined): Trial => (!row ? "none" : Date.parse(row.expires_at) > Date.now() ? "open" : "expired");

/** The company's region as AppTarget.region has it: null the default;
 *  undefined: not read (then no copies near visitors). */
export function factsRegion(company: NonNullable<HostFacts["company"]>): CompanyRegion | null | undefined {
  return company.region === undefined ? undefined : ((company.region as CompanyRegion | null) ?? null);
}

/** Throws when D1 has trouble: an unclaimed trial's website must not go live
 *  on a guess, and the edge has the last answer (AppEdge.target). */
export async function hostFacts(db: D1Database, by: keyof typeof COMPANY, value: string): Promise<HostFacts> {
  const id = COMPANY[by];
  try {
    const [company, trial, own, domain] = await db.batch<any>(
      [companySql(id), trialSql(id), ACTIVE_DOMAINS_SQL(id), ...(by === "hostname" ? [DOMAIN_SQL] : [])].map((sql) => db.prepare(sql).bind(value))
    );
    return { company: company.results[0] ?? null, trial: trialOf(trial.results[0]), own: ownDomainsOf(own.results as DomainLike[]), domain: domain?.results[0] ?? null };
  } catch (e) {
    if (isDbTrouble(e)) throw e;
    // A database without one of the tables or columns yet: one by one, and
    // what is missing counts as none
    console.error("host lookup: not in one trip", String(e).slice(0, 200));
    return oneByOne(db, by, value);
  }
}

async function oneByOne(db: D1Database, by: keyof typeof COMPANY, value: string): Promise<HostFacts> {
  const domain =
    by === "hostname"
      ? await db
          .prepare(DOMAIN_SQL)
          .bind(value)
          .first<CustomDomainRow>()
          .catch((e) => {
            if (!noColumn(e)) throw e;
            return db.prepare(DOMAIN_SQL_0145).bind(value).first<CustomDomainRow>();
          })
      : null;
  const company = by === "hostname" && !domain ? null : await db.prepare(companySql(COMPANY[by])).bind(value).first<NonNullable<HostFacts["company"]>>();
  if (!company) return { company, trial: "none", own: {}, domain };
  const trial = await db
    .prepare(trialSql("?1"))
    .bind(company.id)
    .first<{ expires_at: string }>()
    .catch((e) => {
      if (!/no such table/i.test(String(e))) throw e;
      return null;
    });
  return { company, trial: trialOf(trial), own: await activeOwnDomains(db, company.id), domain };
}

/** All addresses of one company, as a region's object keeps them for a few
 *  seconds (app-region.ts). Not the hostnames an app added for its own
 *  users (added_by, app-user-domains.ts): there can be thousands, so each
 *  of those is asked of D1 (hostFacts), as before this list existed. */
export interface CompanyHosts extends Omit<HostFacts, "domain"> {
  domains: CustomDomainRow[];
}

export async function companyHosts(db: D1Database, companyId: string): Promise<CompanyHosts> {
  const read = (before0146: boolean) =>
    db.batch<any>(
      [companySql("?1"), trialSql("?1"), before0146 ? ACTIVE_DOMAINS_SQL("?1", "") : ACTIVE_DOMAINS_SQL("?1"), `SELECT * FROM custom_domain WHERE company_id = ?1${before0146 ? "" : " AND added_by IS NULL"}`].map((sql) =>
        db.prepare(sql).bind(companyId)
      )
    );
  // (a database without migration 0146: every row is the founder's)
  const [company, trial, own, domains] = await read(false).catch((e) => (noColumn(e) ? read(true) : Promise.reject(e)));
  return { company: company.results[0] ?? null, trial: trialOf(trial.results[0]), own: ownDomainsOf(own.results as DomainLike[]), domains: domains.results };
}

/** An own domain is listed once its row is this old: far longer than any
 *  list is used (REGION_LIMITS.hostsMs), so the list of the company it was
 *  moved from has ended by then: no two companies list it. Each write that
 *  gives a domain to a company sets updated_at (host-near-test checks). */
export const LISTED_AFTER_MS = 60_000;

/** What hostFacts says about an address, when this list has it and it
 *  serves; null: ask D1. */
export function listedFacts({ domains, ...of }: CompanyHosts, by: keyof typeof COMPANY, value: string): HostFacts | null {
  if (!of.company || of.trial !== "none") return null;
  if (by === "slug") return of.company.slug === value ? { ...of, domain: null } : null;
  const domain = by === "hostname" && domains.find((d) => d.hostname === value);
  // One whose page loads may go on to its twin (to_twin): D1 says whether that one is live
  return domain && domain.to_twin !== 1 && isServable(domain) && Date.now() - Date.parse(domain.updated_at || "") >= LISTED_AFTER_MS ? { ...of, domain } : null;
}

/** How a host of this company may be served, as far as agent trials go
 *  (mcp-trial.ts):
 *  - an unclaimed trial: "guard" for a preview on the trials' firmkit.dev
 *    (AppTarget.trial), "no" for everything else (its live hosts, own
 *    domains, any host on openpolsia.app or firmkit.cloud): 404, as if
 *    there were no app;
 *  - an unclaimed trial past its end, not deleted yet: "no" everywhere;
 *  - any other company (claimed trials too): "no" on firmkit.dev (a claimed
 *    trial's old preview hosts are gone), "ok" everywhere else. */
export function trialHostState(trial: Trial, appEnv: AppEnv, onTrialDomain = false): "ok" | "guard" | "no" {
  if (trial === "none") return onTrialDomain ? "no" : "ok";
  return trial === "open" && onTrialDomain && appEnv === "preview" ? "guard" : "no";
}
