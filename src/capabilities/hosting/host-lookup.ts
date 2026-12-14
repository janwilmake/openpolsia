// What D1 knows about the company behind an address, in one trip: a visit to
// a server that doesn't have the address in memory waits for it (worker.ts
// resolveCompanyHost, apps.ts resolveAppHost).
import { isDbTrouble } from "../../platform/db-retry";
import type { CustomDomainRow } from "../domains/domains";
import { TWIN_SQL, isServable, twinHostname } from "../domains/hostname";
import { ACTIVE_DOMAINS_SQL, LIVE_STATUSES, activeOwnDomains, ownDomainsOf, type DomainLike, type OwnDomains } from "./app-address";
import { COMPANY_SEO_COLUMNS } from "./app-seo";
import type { AppEnv } from "./app-serve";

/** An agent trial nobody claimed yet (agent_trial, migrations/0061);
 *  expired: past its end but not deleted yet (the hourly expiry) */
type Trial = "open" | "expired" | "none";

export interface HostFacts {
  company: { id: string; slug: string; brand?: string | null } | null;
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
const companySql = (id: string) => `SELECT id, slug, ${COMPANY_SEO_COLUMNS} FROM "company" WHERE id = ${id}`;
const trialSql = (id: string) => `SELECT expires_at FROM agent_trial WHERE company_id = ${id} AND claimed_at IS NULL AND ended_at IS NULL`;
/** The address's row, with its twin (x <-> www.x) when that one is a live
 *  address of the same app environment (twin_live: where to_twin sends
 *  page loads, company-host.ts) */
const DOMAIN_SQL = `SELECT d.*, (SELECT t.hostname FROM custom_domain t WHERE t.hostname = ${TWIN_SQL("d.hostname")} AND t.company_id = d.company_id
  AND t.app_name IS d.app_name AND t.env = d.env AND t.status IN (${LIVE_STATUSES.map((x) => `'${x}'`).join(", ")}) AND t.ssl_status = 'active') AS twin_live
  FROM custom_domain d WHERE d.hostname = ?1`;

/** twin_live of one row, from the company's rows (as DOMAIN_SQL reads it) */
function withTwin(domain: CustomDomainRow, rows: CustomDomainRow[]): CustomDomainRow {
  const name = twinHostname(domain.hostname);
  const t = rows.find(
    (r) => r.hostname === name && r.company_id === domain.company_id && (r.app_name ?? null) === (domain.app_name ?? null) && r.env === domain.env && LIVE_STATUSES.includes(r.status || "") && r.ssl_status === "active"
  );
  return { ...domain, twin_live: t ? t.hostname : null };
}

const trialOf = (row: { expires_at: string } | null | undefined): Trial => (!row ? "none" : Date.parse(row.expires_at) > Date.now() ? "open" : "expired");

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
  const domain = by === "hostname" ? await db.prepare(DOMAIN_SQL).bind(value).first<CustomDomainRow>() : null;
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
 *  seconds (app-region.ts). */
export interface CompanyHosts extends Omit<HostFacts, "domain"> {
  domains: CustomDomainRow[];
}

export async function companyHosts(db: D1Database, companyId: string): Promise<CompanyHosts> {
  const [company, trial, own, domains] = await db.batch<any>(
    [companySql("?1"), trialSql("?1"), ACTIVE_DOMAINS_SQL("?1"), `SELECT * FROM custom_domain WHERE company_id = ?1`].map((sql) => db.prepare(sql).bind(companyId))
  );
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
  return domain && isServable(domain) && Date.now() - Date.parse(domain.updated_at || "") >= LISTED_AFTER_MS ? { ...of, domain: withTwin(domain, domains) } : null;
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
