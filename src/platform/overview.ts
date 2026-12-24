// What the signed-in pages show of the founder's companies (pages/account-pages.ts):
// every company they own or are a member of (members.ts accessSql, as
// listCompanies), with its own domains, the domains it holds without an
// app on them (parked: bought or imported, domain-sales.ts), its repos and
// its apps (live, or only a preview: the names the DO keeps in D1 with
// each repo's app, repo-index.ts), and its
// people (the owner and the members, with their pictures: only of
// companies the user is in).
// /dashboard also shows each company's connected social accounts (each to
// its profile on the network: social.ts accountProfile; never a token).
// Its MCP calls this week, traffic, phone numbers and this month's revenue and cost: overview-numbers.ts.
// Its stage, one-liner and this week's momentum: company-context.ts.
// A few D1 reads for the whole account (and the user's own placements,
// company-tree.ts: /dashboard shows a company under the one they put it
// under), nothing from the company DOs: fast with dozens of companies.
import { accessSql, roleSql, withMembers, type Role } from "./members";
import { effectiveParents, placementRows, treeOrder } from "./company-tree";
import { brandOf, type Brand } from "./brand";
import { siteHostOf } from "./hosts";
import { platformAppUrl } from "../capabilities/hosting/app-address";
import { FILES_REPO, repoPageUrl } from "../capabilities/git/repos";
import { SITE_NONE } from "../capabilities/git/repo-index";
import { NETWORK_LABEL, accountProfile, isSocialNetwork } from "../capabilities/social/social";
import { companyExtras, type OverviewMoney, type OverviewPhone, type OverviewTraffic } from "./overview-numbers";
import { readContexts } from "./company-context";
import { euCompanyIds } from "./pages/eu-mark";

export interface OverviewDomain {
  hostname: string;
  /** The app it serves ("site": the website) */
  app: string;
  env: "production" | "preview";
  /** Hostname and certificate active at Cloudflare (app-address.ts activeOwnDomains) */
  live: boolean;
  /** The bare domain or www sent on to it (domain_alias: www.example.com's
   *  example.com, or the other way round), if any */
  alias: string | null;
  /** Not live yet: where the app runs meanwhile (its address on the apps
   *  domain, app-address.ts platformAppUrl). Null for a preview, whose
   *  address has a secret token kept in the DO. */
  runsAt: string | null;
  /** Its app environment's main address (an app can have several: domains.ts) */
  main: boolean;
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
  /** The app whose folder it mirrors ("site": the website), if any */
  app: string | null;
}

/** An app with a live version or only a preview (not turned off, not the
 *  website) */
export interface OverviewApp {
  name: string;
  /** Its live address: its own domain when live, else its address on the
   *  apps domain (app-address.ts platformAppUrl); only a preview: its
   *  preview link (appPreviewPath) */
  url: string;
  /** Its address on the apps domain; only a preview: its preview link */
  home: string;
  /** A live version (else only a preview) */
  live: boolean;
}

/** A connected social account (social_account), as /dashboard shows it */
export interface OverviewSocial {
  /** social.ts SocialNetwork (linkedin, x, bluesky, ...) */
  network: string;
  /** The network's name (X, LinkedIn Page) */
  label: string;
  /** "@handle", else the account's name at the network (outside text), else the label */
  text: string;
  /** Its profile on the network, when we can tell it */
  url: string | null;
  /** It needs connecting again */
  stale: boolean;
}

/** An app's preview, for the signed-in people of its company: the worker
 *  sends them on to its address, which holds a token kept in the DO. */
export const appPreviewPath = (companyId: string, app: string) => `/dashboard/app/${encodeURIComponent(companyId)}/${encodeURIComponent(app)}/preview`;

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
  /** The website ("site", at appsHost): null until it is deployed (its
   *  address says "Not live yet"); only a preview: to the preview. Not
   *  indexed yet (repo-index.ts): live (shown, never hidden). */
  site: OverviewApp | null;
  /** /dashboard only (companyOverview: none, its page shows no people) */
  people: OverviewPerson[];
  /** /dashboard only: its level under the companies this user put it
   *  under (0: the top; company-tree.ts) */
  depth?: number;
  /** /dashboard only: its connected social accounts, in the order connected */
  socials?: OverviewSocial[];
  /** /dashboard only: this month's visitors, trend and forms sent, each when worth showing (overview-numbers.ts) */
  traffic?: OverviewTraffic;
  /** /dashboard only: MCP calls per UTC day, last 7 days ending today, when any (overview-numbers.ts) */
  mcpCalls?: number[];
  /** /dashboard only: its phone numbers (overview-numbers.ts) */
  phones?: OverviewPhone[];
  /** /dashboard only, the owner's own: this month's revenue and cost (overview-numbers.ts) */
  money?: OverviewMoney;
  /** /dashboard only: what it is, its stage and this week's momentum (company-context.ts) */
  context?: OverviewContext;
  /** /dashboard only: its documents and stored files (null: not read,
   *  before migration 0150) and their page, /repo/<slug>/files (files-repo.ts) */
  files?: { n: number | null; url: string };
  /** Stored in the EU (company.region = 'eu'): the EU mark (eu-mark.ts) */
  eu?: boolean;
}

/** A company's context as /dashboard shows it: only what is set */
export interface OverviewContext {
  stage: string | null;
  oneLiner: string | null;
  /** Log entries done this ISO week: by the founder and team, and by routines */
  team: number;
  engine: number;
}

type CompanyRow = { id: string; name: string; slug: string; brand: string | null; role: Role; repos: string | null; apps: string | null; site?: number | null; people: string | null };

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
  alias?: string | null;
  parked?: number | null;
  ends?: string | null;
  renews?: number | null;
  /** 1: its app environment's main address */
  main?: number | null;
};

const isLive = (d: Pick<DomainRow, "status" | "ssl_status">) => (d.status === "active" || d.status === "active_redeploying") && d.ssl_status === "active";

/** site: the host the dashboard is open on (its /repo/ pages), so repo links
 *  stay on the site the founder is signed in to; else the company's brand */
function companyOf(c: CompanyRow, rows: DomainRow[], site?: string): OverviewCompany {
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
        return { hostname: d.hostname, app, env, live, alias: d.alias || null, runsAt: live || env === "preview" ? null : platformAppUrl(app, c.slug, env, null, brand.appsDomain), main: !!d.main };
      })
      // Live first, the website first, then by name
      .sort((a, b) => Number(b.live) - Number(a.live) || Number(b.app === "site") - Number(a.app === "site") || a.hostname.localeCompare(b.hostname)),
    parked: rows
      .filter((d) => d.company_id === c.id && d.parked)
      .map((d) => ({ domain: d.hostname, ends: d.ends ? String(d.ends).slice(0, 10) : null, renews: !!d.renews }))
      .sort((a, b) => a.domain.localeCompare(b.domain)),
    // "<name>><app>" each (REPOS)
    repos: (c.repos || "")
      .split(" ")
      .filter(Boolean)
      .map((r) => {
        const [name, app] = r.split(">");
        return { name, url: repoPageUrl(c.slug, name, site || brand.siteDomain), app: app || null };
      })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    // "<name>", "<name>?" with only a preview (APPS)
    apps: (c.apps || "")
      .split(" ")
      .filter(Boolean)
      .sort()
      .map((a) => {
        const name = a.endsWith("?") ? a.slice(0, -1) : a;
        if (name !== a) return { name, url: appPreviewPath(c.id, name), home: appPreviewPath(c.id, name), live: false };
        const home = platformAppUrl(name, c.slug, "production", null, brand.appsDomain);
        // Its main address when live, else another live one
        const own = rows
          .filter((d) => d.company_id === c.id && !d.parked && d.app_name === name && d.env !== "preview" && isLive(d))
          .sort((a, b) => Number(!!b.main) - Number(!!a.main) || a.hostname.localeCompare(b.hostname))[0];
        return { name, url: own ? `https://${own.hostname}` : home, home, live: true };
      }),
    site: siteOf(c),
    people: peopleOf(c.people)
  };
}

/** The website from its company_app row (SITE: repo-index.ts) */
function siteOf(c: CompanyRow): OverviewApp | null {
  const live = c.site == null ? 1 : Number(c.site);
  if (live === SITE_NONE) return null;
  if (live === 0) return { name: "site", url: appPreviewPath(c.id, "site"), home: appPreviewPath(c.id, "site"), live: false };
  const home = `https://${siteHostOf(c.slug, brandOf(c.brand).appsDomain)}`;
  return { name: "site", url: home, home, live: true };
}

/** The company's repos in one column, space-separated, each "<name>><app>"
 *  (a repo or app name has no space or ">": repos.ts normalizeRepoName,
 *  apps.ts validAppName) */
const REPOS = `(SELECT group_concat(r.name || '>' || COALESCE(r.app, ''), ' ') FROM company_repo r WHERE r.company_id = c.id) AS repos`;

/** Its apps' names the same way, "?" after one with only a preview
 *  (company_app.live 0: repo-index.ts; a live redirect, 2, is live like
 *  any other); the website's row on its own (site: NULL not indexed yet,
 *  SITE_NONE none deployed) */
const APPS = `(SELECT group_concat(a.name || CASE a.live WHEN 0 THEN '?' ELSE '' END, ' ') FROM company_app a WHERE a.company_id = c.id AND a.name <> 'site') AS apps,
  (SELECT s.live FROM company_app s WHERE s.company_id = c.id AND s.name = 'site') AS site`;

/** The company's people in one column (JSON): its owner and its members */
const PEOPLE = `(SELECT json_group_array(json_object('n', u.name, 'e', u.email, 'i', u.image, 'o', u.id = c.user_id)) FROM "user" u
  WHERE u.id = c.user_id OR u.id IN (SELECT m.user_id FROM company_member m WHERE m.company_id = c.id)) AS people`;
/** Without the members table (members.ts withMembers): the owner */
const OWNER_ONLY = `(SELECT json_group_array(json_object('n', u.name, 'e', u.email, 'i', u.image, 'o', 1)) FROM "user" u WHERE u.id = c.user_id) AS people`;

/** The founder's own addresses, not those an app added for its users (app-user-domains.ts) */
const FOUNDERS = "d.added_by IS NULL";
const DOMAIN_COLUMNS = `d.company_id, d.hostname, d.app_name, d.env, d.status, d.ssl_status, (SELECT a.hostname FROM domain_alias a WHERE a.primary_hostname = d.hostname) AS alias, 0 AS parked, NULL AS ends, NULL AS renews, COALESCE(d.is_primary, 0) AS main`;

/** The held domains without an app, in the same read (UNION ALL): bought
 *  or imported (registered, not the Registrar's sandbox), with no own
 *  domain of the company in its zone (www.x or x) and no "*" on it.
 *  `where` limits the companies (c). */
const PARKED = (where: string) => `SELECT g.company_id, g.domain, NULL, NULL, NULL, NULL, NULL, 1, g.expires_at, (g.auto_renew = 1 AND g.auto_renew_off_at IS NULL), 0
  FROM domain_registration g JOIN "company" c ON c.id = g.company_id
  WHERE ${where} AND g.state = 'registered' AND g.sandbox = 0
    AND NOT EXISTS (SELECT 1 FROM custom_domain o WHERE o.company_id = g.company_id AND (o.hostname = g.domain OR substr(o.hostname, -length(g.domain) - 1) = '.' || g.domain))
    AND NOT EXISTS (SELECT 1 FROM domain_wildcard w WHERE w.company_id = g.company_id AND w.zone = g.domain)`;

/** Each company's documents (company_documents, repo-index.ts) and stored
 *  files (file_total, file-total.ts): counts kept as they change, no sum */
const FILES = (where: string) => `SELECT c.id AS company_id, COALESCE(d.n, 0) + COALESCE(t.files, 0) AS n FROM "company" c
  LEFT JOIN company_documents d ON d.company_id = c.id LEFT JOIN file_total t ON t.company_id = c.id WHERE ${where}`;

type SocialRow = { company_id: string; network: string; account_id: string; handle: string | null; name: string | null; pds: string | null; stale: number | null };

/** The connected accounts of the companies `where` allows (c), in one
 *  read. No token or secret column is read; only whether it is stale (as
 *  listSocialAccounts: the network said connect again, or expired with no
 *  refresh token). ?2: now. */
const SOCIALS = (where: string) => `SELECT s.company_id, s.network, s.account_id, s.handle, s.name, s.pds,
  (s.last_error = 'reconnect' OR (s.expires_at IS NOT NULL AND s.expires_at <= ?2 AND s.refresh_enc IS NULL)) AS stale
  FROM social_account s JOIN "company" c ON c.id = s.company_id WHERE ${where} ORDER BY s.rowid`;

/** What /dashboard shows of an account: "@handle" (Reddit's u/name), else
 *  its name at the network, else the network; its profile when known. */
export function socialOf(r: SocialRow): OverviewSocial | null {
  if (!isSocialNetwork(r.network)) return null;
  const label = NETWORK_LABEL[r.network];
  const { handle, profileUrl } = accountProfile({ network: r.network, account_id: r.account_id, handle: r.handle, pds: r.pds });
  const name = String(r.name || "").replace(/\s+/g, " ").trim().slice(0, 60);
  const text = handle ? (r.network === "reddit" ? `u/${handle}` : handle.startsWith("@") ? handle : `@${handle}`) : name || label;
  return { network: r.network, label, text, url: profileUrl, stale: !!r.stale };
}

/** All of the user's companies (A to Z, each followed by the ones this
 *  user put under it, A to Z: depth) with their own domains and repos. */
export async function accountOverview(db: D1Database, userId: string, site?: string, now = Date.now()): Promise<OverviewCompany[]> {
  const order = `ORDER BY LOWER(c.name), c.id`;
  const [companies, domains, placed, socials, extras, files] = await Promise.all([
    withMembers(
      () => db.prepare(`SELECT c.id, c.name, c.slug, c.brand, ${roleSql("?1")} AS role, ${REPOS}, ${APPS}, ${PEOPLE} FROM "company" c WHERE ${accessSql("?1")} ${order}`).bind(userId).all<CompanyRow>(),
      () => db.prepare(`SELECT c.id, c.name, c.slug, c.brand, 'owner' AS role, ${REPOS}, ${APPS}, ${OWNER_ONLY} FROM "company" c WHERE c.user_id = ?1 ${order}`).bind(userId).all<CompanyRow>()
    ),
    withMembers(
      () =>
        db
          .prepare(`SELECT ${DOMAIN_COLUMNS} FROM custom_domain d JOIN "company" c ON c.id = d.company_id WHERE ${accessSql("?1")} AND ${FOUNDERS} UNION ALL ${PARKED(accessSql("?1"))}`)
          .bind(userId)
          .all<DomainRow>(),
      () => db.prepare(`SELECT ${DOMAIN_COLUMNS} FROM custom_domain d JOIN "company" c ON c.id = d.company_id WHERE c.user_id = ?1 AND ${FOUNDERS} UNION ALL ${PARKED("c.user_id = ?1")}`).bind(userId).all<DomainRow>()
    ).catch((e) => {
      console.error("overview domains not read", String(e).slice(0, 200));
      return { results: [] as DomainRow[] };
    }),
    placementRows(db, userId),
    withMembers(
      () => db.prepare(SOCIALS(accessSql("?1"))).bind(userId, Date.now()).all<SocialRow>(),
      () => db.prepare(SOCIALS("c.user_id = ?1")).bind(userId, Date.now()).all<SocialRow>()
    ).catch((e) => {
      console.error("overview socials not read", String(e).slice(0, 200));
      return { results: [] as SocialRow[] };
    }),
    companyExtras(db, userId, now),
    withMembers(
      () => db.prepare(FILES(accessSql("?1"))).bind(userId).all<{ company_id: string; n: number }>(),
      () => db.prepare(FILES("c.user_id = ?1")).bind(userId).all<{ company_id: string; n: number }>()
    ).catch((e) => {
      // (before migration 0150)
      console.error("overview files not read", String(e).slice(0, 200));
      return { results: [] as { company_id: string; n: number }[] };
    })
  ]);
  const fileCount = new Map((files.results || []).map((r) => [r.company_id, Number(r.n) || 0]));
  const rows = domains.results || [];
  const byCompany = new Map<string, OverviewSocial[]>();
  for (const r of socials.results || []) {
    const s = socialOf(r);
    if (s) byCompany.set(r.company_id, [...(byCompany.get(r.company_id) || []), s]);
  }
  const list = (companies.results || []).map((c) => {
    const x = extras.get(c.id);
    const files = { n: fileCount.get(c.id) ?? null, url: repoPageUrl(c.slug, FILES_REPO, site || brandOf(c.brand).siteDomain) };
    return { ...companyOf(c, rows, site), socials: byCompany.get(c.id) || [], files, ...(x ? { traffic: x.traffic, phones: x.phones, money: x.money, ...(x.mcpCalls ? { mcpCalls: x.mcpCalls } : {}) } : {}) };
  });
  const parents = effectiveParents(placed, new Set(list.map((c) => c.id)));
  // What each is, its stage and momentum (company-context.ts): none before migration 0134
  const [contexts, eu] = await Promise.all([readContexts(db, list.map((c) => c.id), now), euCompanyIds(db, list.map((c) => c.id))]);
  return treeOrder(list, parents).map(({ item, depth }) => {
    const x = contexts.get(item.id);
    return { ...item, depth, ...(eu.has(item.id) ? { eu: true } : {}), ...(x ? { context: { stage: x.stage, oneLiner: x.oneLiner, team: x.momentum.founderAndTeam, engine: x.momentum.engine } } : {}) };
  });
}

/** Domains bought here whose company the user deleted: theirs until they end. */
export async function looseDomains(db: D1Database, userId: string): Promise<{ domain: string; ends: string | null }[]> {
  const { results } = await db
    .prepare(
      `SELECT r.domain, substr(r.expires_at, 1, 10) AS ends FROM domain_registration r
        WHERE r.user_id = ? AND r.state = 'registered' AND r.sandbox = 0 AND NOT EXISTS (SELECT 1 FROM "company" c WHERE c.id = r.company_id) ORDER BY r.domain LIMIT 50`
    )
    .bind(userId)
    .all<{ domain: string; ends: string | null }>()
    .catch((e) => {
      console.error("loose domains not read", String(e).slice(0, 200));
      return { results: [] as { domain: string; ends: string | null }[] };
    });
  return results || [];
}

/** One company of the user's (any role), with its own and parked domains and repos; null when it isn't theirs. */
export async function companyOverview(db: D1Database, userId: string, companyId: string, site?: string): Promise<OverviewCompany | null> {
  if (!companyId) return null;
  const c = await withMembers(
    () => db.prepare(`SELECT c.id, c.name, c.slug, c.brand, ${roleSql("?2")} AS role, ${REPOS}, ${APPS}, NULL AS people FROM "company" c WHERE c.id = ?1 AND ${accessSql("?2")}`).bind(companyId, userId).first<CompanyRow>(),
    () => db.prepare(`SELECT c.id, c.name, c.slug, c.brand, 'owner' AS role, ${REPOS}, ${APPS}, NULL AS people FROM "company" c WHERE c.id = ?1 AND c.user_id = ?2`).bind(companyId, userId).first<CompanyRow>()
  );
  if (!c) return null;
  const [{ results }, eu] = await Promise.all([
    db
      .prepare(`SELECT ${DOMAIN_COLUMNS} FROM custom_domain d WHERE d.company_id = ?1 AND ${FOUNDERS} UNION ALL ${PARKED("c.id = ?1")}`)
      .bind(c.id)
      .all<DomainRow>()
      .catch(() => ({ results: [] as DomainRow[] })),
    euCompanyIds(db, [c.id])
  ]);
  return { ...companyOf(c, results || [], site), ...(eu.has(c.id) ? { eu: true } : {}) };
}
