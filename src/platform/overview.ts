// What the signed-in pages show of the founder's companies (pages/account-pages.ts):
// every company they own or are a member of (members.ts accessSql, as
// listCompanies), with its own domains. Two D1 reads for the whole
// account, nothing from the company DOs: fast with dozens of companies.
import { accessSql, roleSql, withMembers, type Role } from "./members";
import { brandOf, type Brand } from "./brand";
import { siteHostOf } from "./hosts";

export interface OverviewDomain {
  hostname: string;
  /** The app it serves ("site": the website) */
  app: string;
  env: "production" | "preview";
  /** Hostname and certificate active at Cloudflare (app-address.ts activeOwnDomains) */
  live: boolean;
}

export interface OverviewCompany {
  id: string;
  name: string;
  slug: string;
  role: Role;
  /** Its address on its brand's apps domain (acme.openpolsia.app) */
  appsHost: string;
  /** Its email address on its brand's mail domain */
  address: string;
  domains: OverviewDomain[];
}

type CompanyRow = { id: string; name: string; slug: string; brand: string | null; role: Role };
type DomainRow = { company_id: string; hostname: string; app_name: string | null; env: string | null; status: string | null; ssl_status: string | null };

const isLive = (d: Pick<DomainRow, "status" | "ssl_status">) => (d.status === "active" || d.status === "active_redeploying") && d.ssl_status === "active";

function companyOf(c: CompanyRow, rows: DomainRow[]): OverviewCompany {
  const brand: Brand = brandOf(c.brand);
  return {
    id: c.id,
    name: c.name,
    slug: c.slug,
    role: c.role,
    appsHost: siteHostOf(c.slug, brand.appsDomain),
    address: `${c.slug}@${brand.appsDomain}`,
    domains: rows
      .filter((d) => d.company_id === c.id)
      .map((d) => ({ hostname: d.hostname, app: d.app_name || "site", env: d.env === "preview" ? ("preview" as const) : ("production" as const), live: isLive(d) }))
      // Live first, the website first, then by name
      .sort((a, b) => Number(b.live) - Number(a.live) || Number(b.app === "site") - Number(a.app === "site") || a.hostname.localeCompare(b.hostname))
  };
}

const DOMAIN_COLUMNS = `d.company_id, d.hostname, d.app_name, d.env, d.status, d.ssl_status`;

/** All of the user's companies (A to Z) with their own domains. */
export async function accountOverview(db: D1Database, userId: string): Promise<OverviewCompany[]> {
  const order = `ORDER BY LOWER(c.name), c.id`;
  const [companies, domains] = await Promise.all([
    withMembers(
      () => db.prepare(`SELECT c.id, c.name, c.slug, c.brand, ${roleSql("?1")} AS role FROM "company" c WHERE ${accessSql("?1")} ${order}`).bind(userId).all<CompanyRow>(),
      () => db.prepare(`SELECT c.id, c.name, c.slug, c.brand, 'owner' AS role FROM "company" c WHERE c.user_id = ?1 ${order}`).bind(userId).all<CompanyRow>()
    ),
    withMembers(
      () => db.prepare(`SELECT ${DOMAIN_COLUMNS} FROM custom_domain d JOIN "company" c ON c.id = d.company_id WHERE ${accessSql("?1")}`).bind(userId).all<DomainRow>(),
      () => db.prepare(`SELECT ${DOMAIN_COLUMNS} FROM custom_domain d JOIN "company" c ON c.id = d.company_id WHERE c.user_id = ?1`).bind(userId).all<DomainRow>()
    ).catch((e) => {
      console.error("overview domains not read", String(e).slice(0, 200));
      return { results: [] as DomainRow[] };
    })
  ]);
  const rows = domains.results || [];
  return (companies.results || []).map((c) => companyOf(c, rows));
}

/** One company of the user's (any role), with its own domains; null when it isn't theirs. */
export async function companyOverview(db: D1Database, userId: string, companyId: string): Promise<OverviewCompany | null> {
  if (!companyId) return null;
  const c = await withMembers(
    () => db.prepare(`SELECT c.id, c.name, c.slug, c.brand, ${roleSql("?2")} AS role FROM "company" c WHERE c.id = ?1 AND ${accessSql("?2")}`).bind(companyId, userId).first<CompanyRow>(),
    () => db.prepare(`SELECT c.id, c.name, c.slug, c.brand, 'owner' AS role FROM "company" c WHERE c.id = ?1 AND c.user_id = ?2`).bind(companyId, userId).first<CompanyRow>()
  );
  if (!c) return null;
  const { results } = await db
    .prepare(`SELECT ${DOMAIN_COLUMNS} FROM custom_domain d WHERE d.company_id = ?`)
    .bind(c.id)
    .all<DomainRow>()
    .catch(() => ({ results: [] as DomainRow[] }));
  return companyOf(c, results || []);
}
