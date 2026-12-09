// What the signed-in pages show of the founder's companies (pages/account-pages.ts):
// every company they own or are a member of (members.ts accessSql, as
// listCompanies), with its own domains, the domains it holds without an
// app on them (parked: bought or imported, domain-sales.ts), its repos and
// its live apps (the names the DO keeps in D1: repo-index.ts), and its
// people (the owner and the members, with their pictures: only of
// companies the user is in).
// Two D1 reads for the whole account, nothing from the company DOs: fast
// with dozens of companies.
import { accessSql, roleSql, withMembers, type Role } from "./members";
import { brandOf, type Brand } from "./brand";
import { siteHostOf } from "./hosts";
import { platformAppUrl } from "../capabilities/hosting/app-address";
import { repoPageUrl } from "../capabilities/git/repos";

export interface OverviewDomain {
  hostname: string;
  /** The app it serves ("site": the website) */
  app: string;
  env: "production" | "preview";
  /** Hostname and certificate active at Cloudflare (app-address.ts activeOwnDomains) */
  live: boolean;
  /** Not live yet: where the app runs meanwhile (its address on the apps
   *  domain, app-address.ts platformAppUrl). Null for a preview, whose
   *  address has a secret token kept in the DO. */
  runsAt: string | null;
}

/** A domain the company holds (domain_registration, registered) with no
 *  app on it: no own domain in its zone, no "*" on it. */
export interface OverviewParked {
  domain: string;
  /** Its end at the registrar (YYYY-MM-DD), if known */
  ends: string | null;
  /** Auto-renew on: it renews then, else it ends then */
  renews: boolean;
}

/** Someone in the company: the owner first, then the members by name */
export interface OverviewPerson {
  name: string;
  email: string;
  /** user.image (Google's picture; the page shows it only from Google's hosts) */
  image: string | null;
}

export interface OverviewRepo {
  name: string;
  /** Its page on the brand's site (as listRepos' "page") */
  url: string;
}

/** An app with a live version (not turned off, not the website) */
export interface OverviewApp {
  name: string;
  /** Its live address: its own domain when live, else its address on the
   *  apps domain (app-address.ts platformAppUrl) */
  url: string;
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
  /** A to Z */
  parked: OverviewParked[];
  /** A to Z */
  repos: OverviewRepo[];
  /** A to Z */
  apps: OverviewApp[];
  /** /dashboard only (companyOverview: none, its page shows no people) */
  people: OverviewPerson[];
}

type CompanyRow = { id: string; name: string; slug: string; brand: string | null; role: Role; repos: string | null; apps: string | null; people: string | null };

/** The people column (PEOPLE): JSON, [{n, e, i, o}] (o: the owner) */
function peopleOf(json: string | null): OverviewPerson[] {
  let list: unknown;
  try {
    list = JSON.parse(json || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((p) => p && typeof p === "object")
    .map((p: any) => ({ owner: !!p.o, name: typeof p.n === "string" ? p.n : "", email: typeof p.e === "string" ? p.e : "", image: typeof p.i === "string" ? p.i : null }))
    .sort((a, b) => Number(b.owner) - Number(a.owner) || (a.name || a.email).localeCompare(b.name || b.email))
    .map(({ name, email, image }) => ({ name, email, image }));
}
/** A row of the domains read: an own domain, or (parked = 1) a held domain
 *  without an app, with its end and auto-renew */
type DomainRow = {
  company_id: string;
  hostname: string;
  app_name: string | null;
  env: string | null;
  status: string | null;
  ssl_status: string | null;
  parked?: number | null;
  ends?: string | null;
  renews?: number | null;
};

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
      .filter((d) => d.company_id === c.id && !d.parked)
      .map((d) => {
        const app = d.app_name || "site";
        const env = d.env === "preview" ? ("preview" as const) : ("production" as const);
        const live = isLive(d);
        return { hostname: d.hostname, app, env, live, runsAt: live || env === "preview" ? null : platformAppUrl(app, c.slug, env, null, brand.appsDomain) };
      })
      // Live first, the website first, then by name
      .sort((a, b) => Number(b.live) - Number(a.live) || Number(b.app === "site") - Number(a.app === "site") || a.hostname.localeCompare(b.hostname)),
    parked: rows
      .filter((d) => d.company_id === c.id && d.parked)
      .map((d) => ({ domain: d.hostname, ends: d.ends ? String(d.ends).slice(0, 10) : null, renews: !!d.renews }))
      .sort((a, b) => a.domain.localeCompare(b.domain)),
    repos: (c.repos || "")
      .split(" ")
      .filter(Boolean)
      .sort()
      .map((name) => ({ name, url: repoPageUrl(c.slug, name, brand.siteDomain) })),
    apps: (c.apps || "")
      .split(" ")
      .filter(Boolean)
      .sort()
      .map((name) => {
        const own = rows.filter((d) => d.company_id === c.id && !d.parked && d.app_name === name && d.env !== "preview" && isLive(d)).sort((a, b) => a.hostname.localeCompare(b.hostname))[0];
        return { name, url: own ? `https://${own.hostname}` : platformAppUrl(name, c.slug, "production", null, brand.appsDomain) };
      }),
    people: peopleOf(c.people)
  };
}

/** The company's repo names in one column, space-separated (a repo name
 *  has no space: repos.ts normalizeRepoName) */
const REPOS = `(SELECT group_concat(r.name, ' ') FROM company_repo r WHERE r.company_id = c.id) AS repos`;

/** Its live apps' names the same way (an app name has no space: apps.ts
 *  validAppName) */
const APPS = `(SELECT group_concat(a.name, ' ') FROM company_app a WHERE a.company_id = c.id) AS apps`;

/** The company's people in one column (JSON): its owner and its members */
const PEOPLE = `(SELECT json_group_array(json_object('n', u.name, 'e', u.email, 'i', u.image, 'o', u.id = c.user_id)) FROM "user" u
  WHERE u.id = c.user_id OR u.id IN (SELECT m.user_id FROM company_member m WHERE m.company_id = c.id)) AS people`;
/** Without the members table (members.ts withMembers): the owner */
const OWNER_ONLY = `(SELECT json_group_array(json_object('n', u.name, 'e', u.email, 'i', u.image, 'o', 1)) FROM "user" u WHERE u.id = c.user_id) AS people`;

const DOMAIN_COLUMNS = `d.company_id, d.hostname, d.app_name, d.env, d.status, d.ssl_status, 0 AS parked, NULL AS ends, NULL AS renews`;

/** The held domains without an app, in the same read (UNION ALL): bought
 *  or imported (registered, not the Registrar's sandbox), with no own
 *  domain of the company in its zone (www.x or x) and no "*" on it.
 *  `where` limits the companies (c). */
const PARKED = (where: string) => `SELECT g.company_id, g.domain, NULL, NULL, NULL, NULL, 1, g.expires_at, (g.auto_renew = 1 AND g.auto_renew_off_at IS NULL)
  FROM domain_registration g JOIN "company" c ON c.id = g.company_id
  WHERE ${where} AND g.state = 'registered' AND g.sandbox = 0
    AND NOT EXISTS (SELECT 1 FROM custom_domain o WHERE o.company_id = g.company_id AND (o.hostname = g.domain OR substr(o.hostname, -length(g.domain) - 1) = '.' || g.domain))
    AND NOT EXISTS (SELECT 1 FROM domain_wildcard w WHERE w.company_id = g.company_id AND w.zone = g.domain)`;

/** All of the user's companies (A to Z) with their own domains and repos. */
export async function accountOverview(db: D1Database, userId: string): Promise<OverviewCompany[]> {
  const order = `ORDER BY LOWER(c.name), c.id`;
  const [companies, domains] = await Promise.all([
    withMembers(
      () => db.prepare(`SELECT c.id, c.name, c.slug, c.brand, ${roleSql("?1")} AS role, ${REPOS}, ${APPS}, ${PEOPLE} FROM "company" c WHERE ${accessSql("?1")} ${order}`).bind(userId).all<CompanyRow>(),
      () => db.prepare(`SELECT c.id, c.name, c.slug, c.brand, 'owner' AS role, ${REPOS}, ${APPS}, ${OWNER_ONLY} FROM "company" c WHERE c.user_id = ?1 ${order}`).bind(userId).all<CompanyRow>()
    ),
    withMembers(
      () =>
        db
          .prepare(`SELECT ${DOMAIN_COLUMNS} FROM custom_domain d JOIN "company" c ON c.id = d.company_id WHERE ${accessSql("?1")} UNION ALL ${PARKED(accessSql("?1"))}`)
          .bind(userId)
          .all<DomainRow>(),
      () => db.prepare(`SELECT ${DOMAIN_COLUMNS} FROM custom_domain d JOIN "company" c ON c.id = d.company_id WHERE c.user_id = ?1 UNION ALL ${PARKED("c.user_id = ?1")}`).bind(userId).all<DomainRow>()
    ).catch((e) => {
      console.error("overview domains not read", String(e).slice(0, 200));
      return { results: [] as DomainRow[] };
    })
  ]);
  const rows = domains.results || [];
  return (companies.results || []).map((c) => companyOf(c, rows));
}

/** One company of the user's (any role), with its own and parked domains and repos; null when it isn't theirs. */
export async function companyOverview(db: D1Database, userId: string, companyId: string): Promise<OverviewCompany | null> {
  if (!companyId) return null;
  const c = await withMembers(
    () => db.prepare(`SELECT c.id, c.name, c.slug, c.brand, ${roleSql("?2")} AS role, ${REPOS}, ${APPS}, NULL AS people FROM "company" c WHERE c.id = ?1 AND ${accessSql("?2")}`).bind(companyId, userId).first<CompanyRow>(),
    () => db.prepare(`SELECT c.id, c.name, c.slug, c.brand, 'owner' AS role, ${REPOS}, ${APPS}, NULL AS people FROM "company" c WHERE c.id = ?1 AND c.user_id = ?2`).bind(companyId, userId).first<CompanyRow>()
  );
  if (!c) return null;
  const { results } = await db
    .prepare(`SELECT ${DOMAIN_COLUMNS} FROM custom_domain d WHERE d.company_id = ?1 UNION ALL ${PARKED("c.id = ?1")}`)
    .bind(c.id)
    .all<DomainRow>()
    .catch(() => ({ results: [] as DomainRow[] }));
  return companyOf(c, results || []);
}
