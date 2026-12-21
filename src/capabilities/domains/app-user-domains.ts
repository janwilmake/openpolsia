// An app's own users bring their own domain: a docs tool or a shop builder
// on Firmkit lets ITS users connect docs.theircompany.com or
// theircompany.com. Decided with Jan (14 Dec 2026):
//
// - The switch: "domains": true in the app's openpolsia.json (apps.ts
//   parseAppSettings). The app gets env.CLOUDFLARE_API_TOKEN and
//   env.CLOUDFLARE_ZONE_ID, placeholders (app-domains-key.ts), and calls
//   Cloudflare's own custom_hostnames API with them, unchanged. AppGateway
//   answers those calls here, for the app its props name; a call with any
//   other token is a normal fetch.
//     POST   .../zones/<placeholder>/custom_hostnames {hostname}: made on our
//            zone (domains.ts), Cloudflare's own answer plus cname_target
//            (and apex_tip for a bare domain: domain-guide.ts)
//     GET    .../custom_hostnames (?hostname, page, per_page) and
//            .../custom_hostnames/<id>: only this app's own, with status
//     DELETE .../custom_hostnames/<id>: only its own
//   Anything else with the placeholder (another zone, path or method): 403.
// - Only the live version adds or deletes (a preview lists: a clear 403
//   otherwise). The switch off: its hostnames keep working, none is added.
// - Each is a custom_domain row of the app (added_by 'app', env
//   'production', migration 0146): the host lookup serves the app's live
//   version on it (company-host.ts: its own canonical, never a redirect),
//   and the app reads the Host header itself; no tenant id is kept here.
//   Never a main address, never in the founder's domain flows (FOUNDER_ROW).
// - A hostname already anywhere on Firmkit is refused: an address (also
//   the www or bare twin of another company's), a bare domain sent on, a
//   "*", a catch-all, a zone another company runs here (owned_zone,
//   dns_move), or one this company's app added before that never pointed
//   here (held APP_USER_DOMAINS.holdDays, app_domain_hold). Ownership
//   proof is the user's CNAME (or ALIAS) to us: Cloudflare validates the
//   hostname and its certificate over HTTP. A hostname with any history
//   here (connected before by anyone, this company too, or in a domain
//   bought here by someone else) first needs the TXT record
//   _openpolsia.<hostname> as founders' domains do (a CNAME to us may be
//   left over): nothing is made at Cloudflare until it is there (its GET,
//   or the 15-minute check). No wildcards, no IP addresses. No cap per
//   company (paying lifts limits): only APP_USER_DOMAINS.perDay new ones per
//   app per UTC day, against a loop. Still pending after
//   APP_USER_DOMAINS.pendingDays: removed (checkAppUserDomains, a batch per
//   run).
// - Nobody signs in on these hostnames (their DNS is the user's): the auth
//   broker refuses them as return addresses and the edge refuses /auth/*
//   there and drops the helper's session cookies (app-serve.ts
//   usersDomainRequest). Sign-in happens on the app's own address.
// - Money: APP_USER_DOMAINS.monthMicros per hostname per month (Cloudflare's
//   $0.10 + 10%), from the company owner's wallet, a day at a time from the
//   moment it is added (pending ones too): its first day when added
//   (prepaid; a short wallet is recharged once, else it isn't added), every
//   next day by the daily cron. Ledger kind APP_USERS_KIND. A live one that
//   stopped pointing here (checked hourly) isn't billed after
//   APP_USER_DOMAINS.lapsedDays.
// - A move of the app takes them along (domain-manage.ts applyDomainMove);
//   a deleted app's go when it is purged from the trash (company-do.ts),
//   a deleted company's with it; the admin removes one, or all of an app's
//   (handleAppUserDomainsAdmin). Many at once are switched off in one
//   statement (ADDED_BY_APP_OFF: not served, not billed) and released at
//   Cloudflare APP_USER_DOMAINS.releaseBatch at a time.
//   The founder sees them in the domains list (domainStatus list).
import { reserveDailyLimit } from "../../platform/caps";
import { noStoreJson as json, type Env } from "../../platform/types";
import { chargeWallet } from "../payments/wallet";
import { rechargeNow } from "../payments/wallet-stripe";
import { APP_DOMAINS_ZONE } from "../hosting/app-domains-key";
import { DOMAINS_MIN_RUNTIME } from "../hosting/runtime-api";
import { findZone, guessZone } from "./domain-dns";
import { CNAME_TARGET, PROVIDERS, detectProvider, targetValue } from "./domain-guide";
import {
  cfConfigured,
  createCustomHostname,
  deleteCustomHostname,
  getCustomHostname,
  isNotFound,
  needsOwnershipProof,
  newToken,
  recordConnected,
  refreshDomain,
  releaseDomain,
  saveFromCloudflare,
  twinHostname,
  txtName,
  txtValue,
  wildcardOwner,
  type CustomDomainRow
} from "./domains";
import { ADDED_BY_APP, ADDED_BY_APP_OFF, isPlatformHost, normalizeHostname } from "./hostname";
import { companyDo } from "../../platform/company-region";

export const APP_USER_DOMAINS = {
  /** New hostnames per app per UTC day (against a loop; no total cap) */
  perDay: 20,
  /** Per hostname per month: Cloudflare's $0.10 + 10% (micro-dollars) */
  monthMicros: 110_000,
  /** Never live this long after it was added: removed */
  pendingDays: 7,
  /** GET of one: Cloudflare is asked again at most this often (a live one:
   *  liveRefreshMs), and at most readsPerDay times a day per company (its
   *  API's rate limit is the platform's): else the stored answer */
  refreshMs: 30_000,
  liveRefreshMs: 10 * 60_000,
  readsPerDay: 2000,
  /** The list's pages (Cloudflare's own default and most) */
  perPage: 20,
  maxPerPage: 50,
  /** Pending ones read again at Cloudflare per 15-minute run */
  checkBatch: 25,
  /** A body bigger than this isn't read */
  maxBody: 8 * 1024,
  /** Released at Cloudflare per call or 15-minute run (a stale pending one,
   *  a switched-off one): never thousands in one request */
  releaseBatch: 50,
  /** A pending one removed after pendingDays: this company's apps can't add
   *  it again for this long */
  holdDays: 30,
  /** Live ones read again at Cloudflare about this often */
  liveRecheckMs: 60 * 60_000,
  /** Live, then not pointing here this long: no longer billed */
  lapsedDays: 7
} as const;

/** The wallet ledger's kind, and its label on the usage overview */
export const APP_USERS_KIND = "app_domain";
export const APP_USERS_LABEL = "App users' domains";

const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const dayOf = (ms: number) => iso(ms).slice(0, 10);
/** One day of a hostname in the month of `ms` (micro-dollars): the month's
 *  price spread over its days */
export function dayMicros(ms: number): number {
  const d = new Date(ms);
  const days = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  return Math.round(APP_USER_DOMAINS.monthMicros / days);
}

export interface AppDomainsCaller {
  companyId: string;
  app: string;
  env: "production" | "preview";
}

// ---------- Cloudflare's answer format ----------

const ok = (result: unknown, status = 200, more: Record<string, unknown> = {}) => Response.json({ success: true, errors: [], messages: [], result, ...more }, { status });
const refuse = (status: number, code: number, message: string) => Response.json({ success: false, errors: [{ code, message }], messages: [], result: null }, { status });
const forbidden = (message: string) => refuse(403, 10000, message);
const notFound = () => refuse(404, 1436, "Custom hostname not found.");

/** Which call it is: null for anything this token isn't answered for. */
function routeOf(raw: string): { id: string | null } | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  // (URL already resolved "." and ".." segments, also encoded ones)
  if (url.protocol !== "https:" || url.port || url.hostname.toLowerCase().replace(/\.$/, "") !== "api.cloudflare.com" || url.username || url.password) return null;
  const parts = url.pathname.split("/");
  if (parts.length < 6 || parts.length > 7) return null;
  const [lead, client, v4, zones, zone, list] = parts;
  if (lead !== "" || client !== "client" || v4 !== "v4" || zones !== "zones" || zone !== APP_DOMAINS_ZONE || list !== "custom_hostnames") return null;
  const id = parts[6];
  if (id === undefined || id === "") return { id: null };
  // Cloudflare's ids: a UUID (letters, digits, dashes); anything else is no id of ours
  return /^[A-Za-z0-9-]{1,64}$/.test(id) ? { id } : { id: "" };
}

const ONLY = `This token works only for Cloudflare's custom_hostnames API of zone ${APP_DOMAINS_ZONE} (env.CLOUDFLARE_ZONE_ID): POST and GET .../custom_hostnames, GET and DELETE .../custom_hostnames/<id>.`;

// ---------- Rows ----------

const ROW_OF_APP = `company_id = ? AND app_name = ? AND added_by = '${ADDED_BY_APP}'`;
/** The id of a hostname Cloudflare doesn't have yet (its TXT record first):
 *  this and its token; it keeps working once Cloudflare's id is there */
const OUR_ID = "fk-";
const idOf = (row: Pick<CustomDomainRow, "cf_id" | "token">) => row.cf_id || OUR_ID + row.token;

async function rowById(db: D1Database, c: AppDomainsCaller, id: string): Promise<CustomDomainRow | null> {
  if (!id) return null;
  // Cloudflare's id, or (made before Cloudflare had it: waiting for its TXT record) ours
  const row = await db.prepare(`SELECT * FROM custom_domain WHERE cf_id = ? AND ${ROW_OF_APP}`).bind(id, c.companyId, c.app).first<CustomDomainRow>();
  if (row || !id.startsWith(OUR_ID)) return row;
  return db.prepare(`SELECT * FROM custom_domain WHERE token = ? AND ${ROW_OF_APP}`).bind(id.slice(OUR_ID.length), c.companyId, c.app).first<CustomDomainRow>();
}

const parse = (s: string | null | undefined): Record<string, any> => {
  try {
    const v = JSON.parse(s || "null");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
};

/** A row as Cloudflare shows a custom hostname (what we kept of its last
 *  answer), with cname_target */
function viewOf(row: CustomDomainRow): Record<string, unknown> {
  const v = parse(row.verification);
  const errors: string[] = Array.isArray(v.errors) ? v.errors.filter((e: unknown) => typeof e === "string") : [];
  // Waiting for the TXT record (nothing at Cloudflare yet): that record is the step
  if (!row.verified_at) {
    return {
      id: idOf(row),
      hostname: row.hostname,
      status: "pending",
      ssl: { status: "initializing", method: "http", type: "dv", validation_records: [] },
      ownership_verification: { type: "txt", name: txtName(row.hostname), value: txtValue(row.token) },
      txt_required: true,
      created_at: row.created_at,
      cname_target: CNAME_TARGET
    };
  }
  return {
    id: idOf(row),
    hostname: row.hostname,
    status: v.cf_status || row.status || "pending",
    ssl: {
      status: row.ssl_status || "initializing",
      method: v.ssl_method || "http",
      type: "dv",
      validation_records: Array.isArray(v.validation_records) ? v.validation_records : [],
      ...(errors.length ? { validation_errors: errors.map((message) => ({ message })) } : {})
    },
    ...(v.ownership_verification ? { ownership_verification: v.ownership_verification } : {}),
    ...(v.ownership_verification_http ? { ownership_verification_http: v.ownership_verification_http } : {}),
    ...(errors.length ? { verification_errors: errors } : {}),
    created_at: row.created_at,
    cname_target: CNAME_TARGET
  };
}

// ---------- The bare domain ----------

export interface ApexTip {
  provider: string;
  /** flatten: a CNAME at the bare domain (Cloudflare DNS flattens it);
   *  alias: an ALIAS record there; forward: no such record, so the user
   *  adds www and forwards the bare domain to it */
  mode: "flatten" | "alias" | "forward";
  record?: { type: string; name: string; value: string };
  text: string;
}

/** How a bare domain (theircompany.com) points to us at its DNS provider
 *  (domain-guide.ts PROVIDERS), or null for a subdomain. */
export async function apexTip(hostname: string): Promise<ApexTip | null> {
  if (guessZone(hostname) !== hostname) return null;
  const z = await findZone(hostname).catch(() => null);
  const p = PROVIDERS[z?.found ? detectProvider(z.nameservers) : "other"];
  if (p.apex === "flatten" || p.apex === "alias") {
    const type = p.apex === "flatten" ? "CNAME" : p.apexType || "ALIAS";
    return {
      provider: p.name,
      mode: p.apex,
      record: { type, name: p.apexName, value: targetValue(p) },
      text: `${hostname} is a bare domain: at ${p.name} add a ${type} record for ${p.apexName} to ${CNAME_TARGET}${p.apex === "flatten" ? " (Cloudflare flattens it)" : ""}.${p.apexNote ? " " + p.apexNote : ""}`
    };
  }
  return {
    provider: p.name,
    mode: "forward",
    text: `${hostname} is a bare domain and ${p.name} has no ALIAS record for it: add www.${hostname} instead (CNAME www to ${CNAME_TARGET}) and forward ${hostname} to https://www.${hostname} there (${p.forwardHow || "a permanent redirect"}).`
  };
}

// ---------- Why a hostname can't be added ----------

/** Already on Firmkit in any way, or held for this company: why not; null: free. */
async function takenReason(env: Env, hostname: string, companyId: string, now: number): Promise<string | null> {
  const db = env.DB;
  const taken = `${hostname} is already connected on Firmkit.`;
  const row = await db.prepare(`SELECT company_id FROM custom_domain WHERE hostname = ?`).bind(hostname).first<{ company_id: string }>();
  if (row) return taken;
  if (await db.prepare(`SELECT 1 AS x FROM domain_alias WHERE hostname = ?`).bind(hostname).first()) return taken;
  // The www or bare twin of another company's address: the pair is theirs
  const twin = twinHostname(hostname);
  const other = await db
    .prepare(`SELECT 1 AS x FROM custom_domain WHERE hostname = ?1 AND company_id != ?2 UNION ALL SELECT 1 FROM domain_alias WHERE hostname = ?1 AND company_id != ?2 LIMIT 1`)
    .bind(twin, companyId)
    .first();
  if (other) return `${twin} is connected on Firmkit by someone else, so ${hostname} can't be added here.`;
  if (await wildcardOwner(db, hostname)) return `${hostname} is in a domain connected on Firmkit with "*".`;
  const labels = hostname.split(".");
  const zones = labels.map((_, i) => labels.slice(i).join(".")).slice(0, -1);
  const list = zones.map((_, i) => `?${i + 2}`).join(", ");
  const catchall = await db
    .prepare(`SELECT 1 AS x FROM domain_catchall WHERE zone IN (${list}) AND state != 'removing' AND ?1 = ?1 LIMIT 1`)
    .bind(companyId, ...zones)
    .first()
    .catch(() => null);
  if (catchall) return `${hostname} is in a domain whose every subdomain is connected on Firmkit.`;
  // A zone another company runs here (Firmkit DNS: bought here, moved here)
  const zone = await db
    .prepare(`SELECT 1 AS x FROM owned_zone WHERE zone IN (${list}) AND company_id != ?1 UNION ALL SELECT 1 FROM dns_move WHERE zone IN (${list}) AND company_id != ?1 LIMIT 1`)
    .bind(companyId, ...zones)
    .first()
    .catch(() => null);
  if (zone) return `${hostname} is in a domain whose DNS another company runs on Firmkit.`;
  // Added by this company's app before and never pointed here
  const held = await db
    .prepare(`SELECT until FROM app_domain_hold WHERE hostname = ? AND company_id = ? AND until > ?`)
    .bind(hostname, companyId, iso(now))
    .first<{ until: string }>();
  if (held) return `${hostname} was added before and never pointed here: it can be added again from ${held.until.slice(0, 10)}.`;
  return null;
}

/** Any history here (connected before by anyone, this company too, or "*"
 *  of a parent), or in a domain bought here by someone else: a record to us
 *  may be left over, so the TXT record proves it first. */
async function needsTxt(env: Env, hostname: string, companyId: string): Promise<boolean> {
  if (await needsOwnershipProof(env, hostname, companyId)) return true;
  const labels = hostname.split(".");
  const names = [hostname, ...labels.map((_, i) => "*." + labels.slice(i).join(".")).slice(1, -1)];
  const seen = await env.DB.prepare(`SELECT 1 AS x FROM domain_history WHERE hostname IN (${names.map(() => "?").join(", ")}) LIMIT 1`)
    .bind(...names)
    .first();
  return !!seen;
}

// ---------- The API ----------

type Switch = "on" | "off" | "gone" | "old";

/** The app's switch, in its company's object (CompanyDO.appDomainsSwitch) */
async function switchOf(env: Env, c: AppDomainsCaller): Promise<Switch> {
  const stub = companyDo(env, c.companyId) as unknown as { appDomainsSwitch(app: string): Promise<Switch> };
  return stub.appDomainsSwitch(c.app);
}

/** A call from an app to Cloudflare's custom_hostnames API with the
 *  placeholder token (AppGateway). Never throws. */
export async function handleAppDomainsApi(request: Request, env: Env, c: AppDomainsCaller, now = Date.now()): Promise<Response> {
  try {
    const route = routeOf(request.url);
    if (!route) return forbidden(ONLY);
    const method = request.method.toUpperCase();
    if (route.id === null && method === "GET") return await list(env, c, new URL(request.url));
    if (route.id !== null && method === "GET") return await one(env, c, route.id, now);
    if (route.id === null && method === "POST") return await add(env, c, request, now);
    if (route.id !== null && method === "DELETE") return await remove(env, c, route.id);
    return forbidden(ONLY);
  } catch (e) {
    console.error(JSON.stringify({ app_domains_failed: String((e as Error)?.message || e).slice(0, 200), company: c.companyId, app: c.app }));
    return refuse(502, 10502, "Firmkit couldn't do that just now: try again in a minute.");
  }
}

async function list(env: Env, c: AppDomainsCaller, url: URL): Promise<Response> {
  const q = url.searchParams;
  const perPage = Math.min(APP_USER_DOMAINS.maxPerPage, Math.max(1, Math.floor(Number(q.get("per_page")) || APP_USER_DOMAINS.perPage)));
  const page = Math.max(1, Math.floor(Number(q.get("page")) || 1));
  const host = q.get("hostname");
  const id = q.get("id");
  const where = `${ROW_OF_APP}${host ? " AND hostname = ?" : ""}${id ? " AND cf_id = ?" : ""}`;
  const args: unknown[] = [c.companyId, c.app, ...(host ? [host.trim().toLowerCase().replace(/\.$/, "")] : []), ...(id ? [id] : [])];
  const [count, rows] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM custom_domain WHERE ${where}`).bind(...args).first<{ n: number }>(),
    env.DB.prepare(`SELECT * FROM custom_domain WHERE ${where} ORDER BY created_at, hostname LIMIT ? OFFSET ?`).bind(...args, perPage, (page - 1) * perPage).all<CustomDomainRow>()
  ]);
  const total = Number(count?.n) || 0;
  const result = (rows.results || []).map(viewOf);
  return ok(result, 200, { result_info: { page, per_page: perPage, count: result.length, total_count: total, total_pages: Math.ceil(total / perPage) } });
}

async function one(env: Env, c: AppDomainsCaller, id: string, now: number): Promise<Response> {
  const row = await rowById(env.DB, c, id);
  if (!row) return notFound();
  const age = now - Date.parse(row.updated_at || "");
  const live = row.status === "active" && row.ssl_status === "active";
  if (age < (live ? APP_USER_DOMAINS.liveRefreshMs : APP_USER_DOMAINS.refreshMs)) return ok(viewOf(row));
  if (!(await reserveDailyLimit(env.DB, `app_user_domain_read:${c.companyId}`, APP_USER_DOMAINS.readsPerDay))) return ok(viewOf(row));
  // Waiting for its TXT record: looked for now, and once there made at Cloudflare
  if (!row.verified_at || !row.cf_id) {
    const fresh = await advance(env, row);
    return fresh ? ok(viewOf(fresh)) : notFound();
  }
  const r = await getCustomHostname(env, row.cf_id);
  if (!r.ok) {
    if (isNotFound(r)) {
      // Gone at Cloudflare: gone here too
      await releaseDomain(env, row, true);
      return notFound();
    }
    return ok(viewOf(row));
  }
  await saveFromCloudflare(env, row, r.result);
  return ok({ ...r.result, cname_target: CNAME_TARGET });
}

async function remove(env: Env, c: AppDomainsCaller, id: string): Promise<Response> {
  if (c.env !== "production") return forbidden("Only the live version of the app removes its users' domains; a preview lists them.");
  const row = await rowById(env.DB, c, id);
  if (!row) return notFound();
  const r = await releaseDomain(env, row, false);
  if (!r.ok) return refuse(502, 10502, `Cloudflare couldn't remove it: ${r.error}`);
  return ok({ id });
}

async function add(env: Env, c: AppDomainsCaller, request: Request, now: number): Promise<Response> {
  if (c.env !== "production") return forbidden("Only the live version of the app adds its users' domains (promote it); a preview lists them.");
  if (!cfConfigured(env)) return refuse(503, 10503, "Custom domains are not configured on this server.");
  const sw = await switchOf(env, c);
  if (sw === "gone") return forbidden(`The app ${c.app} isn't live here (turned off, moving, or not deployed live).`);
  if (sw === "old") return forbidden(`The live version of ${c.app} runs on an app runtime older than ${DOMAINS_MIN_RUNTIME}: deploy it again (and promote it), then it adds its users' domains.`);
  if (sw === "off") return forbidden(`Add "domains": true to the openpolsia.json of ${c.app} and deploy it live: then it adds its users' domains. Those it added keep working.`);
  const text = await request.text();
  if (text.length > APP_USER_DOMAINS.maxBody) return refuse(400, 1400, "The request body is too large.");
  let body: unknown;
  try {
    body = JSON.parse(text || "null");
  } catch {
    return refuse(400, 1400, 'The body is JSON: {"hostname": "docs.example.com"}.');
  }
  const raw = body && typeof body === "object" ? (body as { hostname?: unknown }).hostname : undefined;
  if (typeof raw !== "string" || !raw.trim()) return refuse(400, 1400, 'hostname: e.g. {"hostname": "docs.example.com"}.');
  if (raw.includes("*")) return refuse(400, 1400, "Wildcards aren't added: one hostname at a time.");
  const n = normalizeHostname(raw);
  if ("error" in n) return refuse(400, 1400, n.error);
  const hostname = n.hostname;
  if (isPlatformHost(hostname, env)) return refuse(400, 1400, "That is Firmkit's own domain.");
  const why = await takenReason(env, hostname, c.companyId, now);
  if (why) return refuse(409, 1406, why);
  if (!(await reserveDailyLimit(env.DB, `app_user_domain:${c.companyId}:${c.app}`, APP_USER_DOMAINS.perDay))) {
    return refuse(429, 10429, `${c.app} added ${APP_USER_DOMAINS.perDay} domains today, the most a day. Try again tomorrow (UTC).`);
  }
  const owner = await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(c.companyId).first<{ user_id: string }>();
  if (!owner) return forbidden("No such company.");

  // Any history here: the TXT record first (needsTxt)
  let txt = await needsTxt(env, hostname, c.companyId);
  // The row first: it holds the hostname (its PRIMARY KEY), not served
  // until Cloudflare has it (cf_id). Proven by the user's record to us
  // (and, with history, the TXT record first: verified_at stays empty)
  const at = iso(now);
  try {
    const r = await env.DB.prepare(
      `INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, created_at, updated_at, added_by)
       SELECT ?1, ?2, ?3, 'production', ?4, ?5, ?6, ?6, '${ADDED_BY_APP}' WHERE EXISTS (SELECT 1 FROM "company" WHERE id = ?2)`
    )
      .bind(hostname, c.companyId, c.app, newToken(), txt ? null : at, at)
      .run();
    if (!r.meta?.changes) return forbidden("No such company.");
  } catch (e) {
    if (/UNIQUE|constraint/i.test(String(e))) return refuse(409, 1406, `${hostname} is already connected on Firmkit.`);
    throw e;
  }
  const drop = () => env.DB.prepare(`DELETE FROM custom_domain WHERE hostname = ? AND company_id = ? AND added_by = '${ADDED_BY_APP}' AND cf_id IS NULL`).bind(hostname, c.companyId).run();
  // Asked again now that the row holds the name: a claim ("*" ticked) or a
  // name connected meanwhile by another company asks for the TXT record
  if (!txt && (await needsTxt(env, hostname, c.companyId))) {
    await env.DB.prepare(`UPDATE custom_domain SET verified_at = NULL WHERE hostname = ? AND company_id = ? AND added_by = '${ADDED_BY_APP}' AND cf_id IS NULL`).bind(hostname, c.companyId).run();
    txt = true;
  }

  // Its first day, from the owner's wallet (prepaid: a short wallet is
  // recharged once from the saved card, else it isn't added)
  const ref = `app_domain:${c.companyId}:${hostname}:${dayOf(now)}`;
  const micros = dayMicros(now);
  const charge = () =>
    chargeWallet(env.DB, { userId: owner.user_id, companyId: c.companyId, kind: APP_USERS_KIND, micros, ref, note: `${APP_USERS_LABEL}: ${hostname} (${c.app}), ${dayOf(now)}`, prepaid: true, now });
  let paid = await charge();
  if (paid === "short") {
    const rc = await rechargeNow(env, owner.user_id, now, { needCents: 1 }).catch(() => "failed" as const);
    if (rc === "charged") paid = await charge();
  }
  if (paid === "short") {
    await drop();
    return refuse(402, 10402, "The company's usage wallet can't pay for another domain: the founder adds credit (or turns on auto-recharge).");
  }
  const giveBack = () =>
    paid === "charged"
      ? chargeWallet(env.DB, { userId: owner.user_id, companyId: c.companyId, kind: APP_USERS_KIND, micros: -micros, ref: `${ref}:back`, note: `${APP_USERS_LABEL}: ${hostname} not added, given back`, prepaid: false, now }).catch(() => "dup" as const)
      : null;

  // Waiting for the TXT record: nothing at Cloudflare yet (its GET, or the 15-minute check, looks)
  if (txt) {
    const row = await env.DB.prepare(`SELECT * FROM custom_domain WHERE hostname = ? AND company_id = ? AND added_by = '${ADDED_BY_APP}'`).bind(hostname, c.companyId).first<CustomDomainRow>();
    if (!row) return refuse(409, 1406, `${hostname} is already connected on Firmkit.`);
    console.log(JSON.stringify({ app_user_domain: "added, TXT first", company: c.companyId, app: c.app }));
    return ok(viewOf(row));
  }
  const r = await createCustomHostname(env, hostname);
  if (!r.ok) {
    await drop();
    await giveBack();
    if (/duplicate|already exists/i.test(r.error)) return refuse(409, 1406, `${hostname} is already connected on Firmkit.`);
    return refuse(r.httpStatus >= 400 && r.httpStatus < 500 ? 400 : 502, 1400, `Cloudflare couldn't add it: ${r.error}`);
  }
  // Kept here, or not at Cloudflare either (never a hostname there that nothing here knows)
  try {
    const row = await env.DB.prepare(`SELECT * FROM custom_domain WHERE hostname = ? AND company_id = ? AND added_by = '${ADDED_BY_APP}'`).bind(hostname, c.companyId).first<CustomDomainRow>();
    if (!row) throw new Error("its row went meanwhile");
    await saveFromCloudflare(env, row, r.result);
  } catch (e) {
    console.error(JSON.stringify({ app_user_domain_not_saved: String((e as Error)?.message || e).slice(0, 200), company: c.companyId }));
    await deleteCustomHostname(env, r.result.id).catch(() => null);
    await drop().catch(() => null);
    await giveBack();
    return refuse(502, 10502, "Firmkit couldn't add it just now: try again in a minute.");
  }
  await recordConnected(env, hostname, c.companyId);
  const tip = await apexTip(hostname).catch(() => null);
  console.log(JSON.stringify({ app_user_domain: "added", company: c.companyId, app: c.app }));
  return ok({ ...r.result, cname_target: CNAME_TARGET, ...(tip ? { apex_tip: tip } : {}) });
}

/** A hostname waiting for its TXT record, or made here but not at
 *  Cloudflare: brought forward (refreshDomain: the TXT record, then
 *  Cloudflare). The fresh row, or null when it is gone. */
async function advance(env: Env, row: CustomDomainRow): Promise<CustomDomainRow | null> {
  return refreshDomain(env, row, true);
}

// ---------- Crons ----------

/** Switched-off ones (ADDED_BY_APP_OFF) released at Cloudflare and here,
 *  at most `most` (of one company or app, when given). */
async function releaseOff(env: Env, most: number, of?: { companyId: string; app?: string }): Promise<string[]> {
  const where = of ? ` AND company_id = ?${of.app ? " AND app_name = ?" : ""}` : "";
  const { results } = await env.DB.prepare(`SELECT * FROM custom_domain WHERE added_by = '${ADDED_BY_APP_OFF}'${where} ORDER BY updated_at LIMIT ${Math.max(0, Math.floor(most))}`)
    .bind(...(of ? [of.companyId, ...(of.app ? [of.app] : [])] : []))
    .all<CustomDomainRow>();
  const gone: string[] = [];
  for (const row of results || []) if ((await releaseDomain(env, row, true)).ok) gone.push(row.hostname);
  return gone;
}

/** Switch off (not served, not billed: one statement, any number) the
 *  hostnames an app added, or all of a company's apps' (before: only
 *  those added by then); releaseOff and the 15-minute check release them. */
export async function switchOffAppUserDomains(db: D1Database, companyId: string, app?: string, before?: string): Promise<number> {
  const r = await db
    .prepare(
      `UPDATE custom_domain SET added_by = '${ADDED_BY_APP_OFF}', updated_at = ?1 WHERE company_id = ?2 AND added_by = '${ADDED_BY_APP}'${app ? " AND app_name = ?3" : ""}${before ? ` AND created_at <= ?${app ? 4 : 3}` : ""}`
    )
    .bind(iso(Date.now()), companyId, ...(app ? [app] : []), ...(before ? [before] : []))
    .run();
  return Number(r.meta?.changes) || 0;
}

/** Every 15 minutes, a batch of each (never thousands in one run):
 *  - deleted companies' ones switched off; switched-off ones released;
 *  - pending ones older than pendingDays read once more, then removed (and
 *    held for this company holdDays);
 *  - pending ones: the TXT record looked for, Cloudflare read again;
 *  - live ones read again about hourly: one that stopped pointing here is
 *    marked lapsed (not billed after lapsedDays), back again: unmarked. */
export async function checkAppUserDomains(env: Env, now = Date.now()): Promise<{ released: number; stale: number; checked: number; live: number }> {
  const out = { released: 0, stale: 0, checked: 0, live: 0 };
  const db = env.DB;
  const batch = APP_USER_DOMAINS.releaseBatch;
  await db
    .prepare(`UPDATE custom_domain SET added_by = '${ADDED_BY_APP_OFF}', updated_at = ? WHERE added_by = '${ADDED_BY_APP}' AND company_id NOT IN (SELECT id FROM "company")`)
    .bind(iso(now))
    .run();
  out.released = (await releaseOff(env, batch)).length;
  if (!cfConfigured(env)) return out;
  // Never live within pendingDays: read once more, then removed (oldest first: the cursor)
  const { results: old } = await db
    .prepare(`SELECT * FROM custom_domain WHERE added_by = '${ADDED_BY_APP}' AND active_at IS NULL AND created_at < ? ORDER BY created_at LIMIT ${batch}`)
    .bind(iso(now - APP_USER_DOMAINS.pendingDays * DAY_MS))
    .all<CustomDomainRow>();
  for (const row of old || []) {
    const fresh = row.cf_id ? await getCustomHostname(env, row.cf_id) : null;
    if (fresh?.ok) {
      await saveFromCloudflare(env, row, fresh.result);
      if (fresh.result.status === "active" && fresh.result.ssl?.status === "active") continue;
    }
    if (!(await releaseDomain(env, row, true)).ok) continue;
    out.stale++;
    await db
      .prepare(`INSERT INTO app_domain_hold (hostname, company_id, until) VALUES (?1, ?2, ?3) ON CONFLICT(hostname) DO UPDATE SET company_id = excluded.company_id, until = excluded.until`)
      .bind(row.hostname, row.company_id, iso(now + APP_USER_DOMAINS.holdDays * DAY_MS))
      .run();
  }
  // Pending: the TXT record (then Cloudflare), or Cloudflare's status
  const { results: pending } = await db
    .prepare(`SELECT * FROM custom_domain WHERE added_by = '${ADDED_BY_APP}' AND active_at IS NULL ORDER BY COALESCE(updated_at, '') LIMIT ?`)
    .bind(APP_USER_DOMAINS.checkBatch)
    .all<CustomDomainRow>();
  for (const row of pending || []) {
    out.checked++;
    if (!row.verified_at || !row.cf_id) {
      await advance(env, row);
      continue;
    }
    const r = await getCustomHostname(env, row.cf_id);
    if (r.ok) await saveFromCloudflare(env, row, r.result);
    else if (isNotFound(r)) await releaseDomain(env, row, true);
  }
  // Live: read again about hourly; lapsed or back
  const { results: live } = await db
    .prepare(`SELECT * FROM custom_domain WHERE added_by = '${ADDED_BY_APP}' AND active_at IS NOT NULL AND cf_id IS NOT NULL AND COALESCE(updated_at, '') < ? ORDER BY COALESCE(updated_at, '') LIMIT ?`)
    .bind(iso(now - APP_USER_DOMAINS.liveRecheckMs), APP_USER_DOMAINS.checkBatch)
    .all<CustomDomainRow>();
  for (const row of live || []) {
    out.live++;
    const r = await getCustomHostname(env, row.cf_id!);
    if (!r.ok) {
      if (isNotFound(r)) await releaseDomain(env, row, true);
      continue;
    }
    await saveFromCloudflare(env, row, r.result);
    const serves = r.result.status === "active" && r.result.ssl?.status === "active";
    await db
      .prepare(serves ? `UPDATE custom_domain SET lapsed_at = NULL WHERE hostname = ? AND lapsed_at IS NOT NULL` : `UPDATE custom_domain SET lapsed_at = COALESCE(lapsed_at, ?2) WHERE hostname = ?1`)
      .bind(row.hostname, ...(serves ? [] : [iso(now)]))
      .run();
  }
  return out;
}

/** Daily: each hostname's day charged (those added before today: today's
 *  first day was charged when it was added; not one that stopped pointing
 *  here more than lapsedDays ago). */
export async function appUserDomainsDaily(env: Env, now = Date.now()): Promise<{ charged: number; micros: number }> {
  const out = { charged: 0, micros: 0 };
  const day = dayOf(now);
  const { results } = await env.DB.prepare(
    `SELECT d.company_id, c.user_id, COUNT(*) AS n FROM custom_domain d JOIN "company" c ON c.id = d.company_id
      WHERE d.added_by = '${ADDED_BY_APP}' AND d.created_at < ?1 AND (d.lapsed_at IS NULL OR d.lapsed_at > ?2) GROUP BY d.company_id, c.user_id`
  )
    .bind(`${day}T00:00:00.000Z`, iso(now - APP_USER_DOMAINS.lapsedDays * DAY_MS))
    .all<{ company_id: string; user_id: string; n: number }>();
  for (const g of results || []) {
    const n = Number(g.n) || 0;
    if (!n) continue;
    const micros = n * dayMicros(now);
    // Usage that happened: booked whatever the balance (the apps' budget stop does the rest)
    const r = await chargeWallet(env.DB, {
      userId: g.user_id,
      companyId: g.company_id,
      kind: APP_USERS_KIND,
      micros,
      ref: `app_domains:${g.company_id}:${day}`,
      note: `${APP_USERS_LABEL}: ${n} × $${(APP_USER_DOMAINS.monthMicros / 1_000_000).toFixed(2)} a month, ${day}`,
      prepaid: false,
      now
    }).catch((e) => (console.error("app user domains: not charged", String(e).slice(0, 200)), "dup" as const));
    if (r === "charged") {
      out.charged++;
      out.micros += micros;
    }
  }
  return out;
}

// ---------- The app's lifecycle ----------

/** The hostnames an app added for its users go (the app was purged from
 *  the trash; before: only those added by then): switched off at once,
 *  released releaseBatch now and the rest by the 15-minute check. */
export async function removeAppUserDomains(env: Env, companyId: string, app: string, before?: string): Promise<number> {
  const off = await switchOffAppUserDomains(env.DB, companyId, app, before);
  if (off) await releaseOff(env, APP_USER_DOMAINS.releaseBatch, { companyId, app });
  return off;
}

// ---------- What the founder sees (domainStatus list) ----------

export interface AppUsersGroup {
  company: string;
  app: string;
  hostnames: number;
  live: number;
  pending: number;
  usdPerMonth: number;
  /** The first ones, oldest first */
  list: { hostname: string; status: string }[];
}

/** The app users' domains in every company this account owns, per app. */
export async function appUserDomainsOfOwner(db: D1Database, userId: string): Promise<AppUsersGroup[]> {
  const { results } = await db
    .prepare(
      `SELECT d.company_id, c.slug, d.app_name, COUNT(*) AS n,
          SUM(CASE WHEN d.status IN ('active', 'active_redeploying') AND d.ssl_status = 'active' THEN 1 ELSE 0 END) AS live
        FROM custom_domain d JOIN "company" c ON c.id = d.company_id
        WHERE c.user_id = ? AND d.added_by = '${ADDED_BY_APP}' GROUP BY d.company_id, c.slug, d.app_name ORDER BY c.slug, d.app_name LIMIT 100`
    )
    .bind(userId)
    .all<{ company_id: string; slug: string; app_name: string; n: number; live: number }>();
  const out: AppUsersGroup[] = [];
  for (const g of results || []) {
    const some = await db
      .prepare(`SELECT hostname, status, ssl_status FROM custom_domain WHERE ${ROW_OF_APP} ORDER BY created_at, hostname LIMIT 20`)
      .bind(g.company_id, g.app_name)
      .all<{ hostname: string; status: string | null; ssl_status: string | null }>();
    const n = Number(g.n) || 0;
    const live = Number(g.live) || 0;
    out.push({
      company: g.slug,
      app: g.app_name,
      hostnames: n,
      live,
      pending: n - live,
      usdPerMonth: Math.round(n * APP_USER_DOMAINS.monthMicros) / 1_000_000,
      list: (some.results || []).map((r) => ({ hostname: r.hostname, status: r.status === "active" && r.ssl_status === "active" ? "live" : r.status || "pending" }))
    });
  }
  return out;
}

// ---------- The admin ----------

/** The admin's switch (admin.ts runs it, audited):
 *    GET  /admin/api/app-user-domains?company=<id or slug>&app=<name>
 *    POST /admin/api/app-user-domains/off {hostname} or {company, app}:
 *         one hostname removed (Cloudflare and D1), or every one of an app
 *         switched off at once and released a batch at a time */
export async function handleAppUserDomainsAdmin(request: Request, env: Env, url: URL): Promise<Response | null> {
  const p = url.pathname;
  if (p !== "/admin/api/app-user-domains" && p !== "/admin/api/app-user-domains/off") return null;
  const companyOf = async (v: unknown) =>
    typeof v === "string" && v ? await env.DB.prepare(`SELECT id, slug FROM "company" WHERE id = ?1 OR slug = ?1`).bind(v).first<{ id: string; slug: string }>() : null;
  if (p === "/admin/api/app-user-domains" && request.method === "GET") {
    const company = await companyOf(url.searchParams.get("company"));
    if (!company) return json({ error: "company: its id or slug" }, 400);
    const app = url.searchParams.get("app");
    const { results } = await env.DB.prepare(
      `SELECT hostname, app_name, status, ssl_status, cf_id, created_at, active_at FROM custom_domain WHERE company_id = ? AND added_by = '${ADDED_BY_APP}'${app ? " AND app_name = ?" : ""} ORDER BY app_name, created_at LIMIT 1000`
    )
      .bind(company.id, ...(app ? [app] : []))
      .all();
    return json({ company: company.slug, domains: results || [] });
  }
  if (p === "/admin/api/app-user-domains/off" && request.method === "POST") {
    const body = (await request.json().catch(() => null)) as { hostname?: unknown; company?: unknown; app?: unknown } | null;
    if (body && typeof body.hostname === "string" && body.hostname) {
      const row = await env.DB.prepare(`SELECT * FROM custom_domain WHERE hostname = ? AND added_by = '${ADDED_BY_APP}'`).bind(body.hostname.trim().toLowerCase()).first<CustomDomainRow>();
      if (!row) return json({ error: "No app user's domain by that hostname." }, 404);
      const r = await releaseDomain(env, row, true);
      return r.ok ? json({ removed: [row.hostname], company: row.company_id, app: row.app_name }) : json({ error: r.error }, 502);
    }
    const company = await companyOf(body?.company);
    if (!company || typeof body?.app !== "string" || !body.app) return json({ error: "hostname, or company and app" }, 400);
    // All at once switched off; released a batch now, the rest by the 15-minute check
    const off = await switchOffAppUserDomains(env.DB, company.id, body.app);
    const removed = await releaseOff(env, APP_USER_DOMAINS.releaseBatch, { companyId: company.id, app: body.app });
    return json({ switchedOff: off, removed, releasing: Math.max(0, off - removed.length), company: company.slug, app: body.app });
  }
  return json({ error: "Not found" }, 404);
}
