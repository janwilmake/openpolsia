// "Connect with Cloudflare": when a founder's domain is on Cloudflare, one
// sign-in adds the records for them (OAuth, authorization code + PKCE, token
// sent with client_secret_post).
//
// 1. start: a single-use state row (user, company, app, hostname, PKCE
//    verifier; 10 minutes), then off to Cloudflare's consent screen
//    (scopes zone.read dns.write).
// 2. callback: the state must belong to the signed-in founder. Exchange the
//    code and find the zone in their account. It only counts (and we only
//    touch it) when the zone is active AND the nameservers the internet uses
//    for the domain are that zone's nameservers: anyone can add any domain
//    to their own Cloudflare account as a pending zone, so having the zone
//    alone proves nothing. Then look at the records at the website address
//    and the bare domain. Records of ours are kept. A read-only record (a
//    Worker's custom domain: Cloudflare manages it, meta.read_only) is
//    "locked": we never touch it (see 5). Any other A/AAAA/CNAME there is NOT
//    replaced silently: the token goes into a new 10-minute state row
//    (AES-GCM encrypted) and the founder sees what's there and decides
//    (Replace, or Keep: then only the names that are free get ours).
// 3. Create CNAME www -> fallback.openpolsia.com and CNAME @ -> the same
//    (Cloudflare flattens it), DNS only, comment "OpenPolsia"; when
//    replacing, the old record goes only right before ours is made, and comes
//    back if ours fails. Mark the domain proven, create the custom hostnames
//    (www and the bare domain, which redirects to www; a bare domain whose
//    record stays someone else's is not used).
// 4. When Cloudflare refuses (or a name is locked), the founder sees
//    Cloudflare's own words (cleaned, short) and "Try again": the token waits
//    encrypted in a "retry" state row (10 minutes), so trying again needs no
//    new sign-in; after that a new sign-in.
// 5. A locked name (a Worker's custom domain) is a guided manual step: we
//    never change anything in the founder's Workers. The page says which
//    names are attached to a Worker, links to Cloudflare's dashboard, and
//    asks the founder to remove them there. Meanwhile it polls checkWorker
//    (GET /api/domains/cloudflare/check?state=): with the waiting token,
//    only the DNS records at the locked names of the proven zone are read.
//    Once a name is free the page calls "Try again" (same token, no new
//    sign-in) and the normal flow above adds our records. When the 10
//    minutes are up, Try again starts a new sign-in.
//    "Find the Worker" (optional, the founder's choice): a new sign-in that
//    also asks for workers-scripts.metadata_read (Workers Metadata
//    Read-Only). After the same zone checks we list the account's Worker
//    domains for exactly the locked names of this zone (GET
//    /accounts/{account}/workers/domains, the account from the zone), to
//    name the Worker and link to it. That scope can't change a Worker, and
//    we make no write call to any Workers endpoint. Declined or refused:
//    the page shows the same steps with a link to Workers & Pages. The
//    guided step's waiting state goes along sealed in the new state row:
//    a cancel at Cloudflare brings the step back (its token still waits),
//    and it is revoked once the new sign-in works.
//    /check looks at Cloudflare at most once per state every 2 seconds.
// One sign-in for everything the founder ticked on the domain (the setup,
// see Setup below): the website address (and its bare domain), the preview
// address of the same app, "*" (domain-wildcard.ts) and, when email on the
// domain is waiting for its records, those too (applyMailRecords, after the
// zone check). With only "*" ticked the sign-in starts from "*" itself.
// Email on the founder's own domain (mail-domain.ts) uses the same sign-in
// with purpose "mail" (startMailConnect, base scopes only: never the Workers
// scope): the callback runs the same zone checks (zoneIsProof), adds the
// records Resend asks for (planMailRecords: never over an existing record,
// never the domain's own MX or SPF, nothing deleted), comment "OpenPolsia",
// and asks Resend to verify. No replace question and no Worker step there:
// what's in the way is left, and the domain page lists the records.
// A "mail" sign-in may also be a claim (mail-claim): the zone check proves
// the domain is the founder's, so another company's unverified claim on it
// is taken over (createMailDomain with proven) before the records are made.
// The token is never stored in plain text, logged or returned; it's revoked
// (best effort) when the records are done or the state row expires.
// OAuth access tokens are sent like API tokens (Authorization: Bearer) to
// https://api.cloudflare.com/client/v4, as Wrangler does with its OAuth tokens.

import type { Env } from "./types";
import { CNAME_TARGET } from "./domain-guide";
import { findZone } from "./domain-dns";
import { detectProvider } from "./domain-guide";
import { refreshDomain } from "./domains";
import { addBareDomain, bareOf, envOf, getAppDomain, markAliasVerified, getAlias, releaseAlias, MAIN_APP, type DomainEnv, type DomainRow } from "./domain-setup";
import { getWildcard, markWildcardDone, markWildcardProven, wildcardName } from "./domain-wildcard";
import { isActiveDomain } from "./app-address";
import { createMailDomain, getMailDomain, planMailRecords, startVerify, storedRecords, type ExistingRecord } from "./mail-domain";

const AUTHORIZE_URL = "https://dash.cloudflare.com/oauth2/auth";
const TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
const REVOKE_URL = "https://dash.cloudflare.com/oauth2/revoke";
const API = "https://api.cloudflare.com/client/v4";
const SCOPES = "zone.read dns.write";
/** Only for "Find the Worker" (optional): Workers Metadata Read-Only, the
 *  scope id as Cloudflare's scope catalogue lists it. It lets us list which
 *  Worker holds a hostname; it can't change a Worker. The OAuth client must
 *  list it among its scopes. */
export const WORKERS_SCOPE = "workers-scripts.metadata_read";
/** Cloudflare's dashboard (links for the founder; never called by us) */
const DASH = "https://dash.cloudflare.com";
const STATE_TTL_MS = 10 * 60_000;

/** Result codes in the redirect back to the domain page (the page has the words). */
export type CfResultCode =
  | "done"
  | "kept"
  | "replace"
  | "denied"
  | "expired"
  | "not_cloudflare"
  | "zone_not_found"
  | "zone_not_active"
  | "token_failed"
  | "records_failed"
  /** The website address is attached to a Worker (read-only record): nothing changed */
  | "worker_domain"
  /** The website address is done; the bare domain is attached to a Worker */
  | "worker_bare"
  /** The website address is done; Cloudflare refused the bare domain's record */
  | "bare_failed"
  | "failed";

/** Results after which "Try again" can reuse the token (a "retry" state). */
const RETRYABLE = new Set<CfResultCode>(["records_failed", "worker_domain", "worker_bare", "bare_failed"]);

// --- Small crypto helpers ---

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
function randomB64(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
async function sha256(s: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s))));
}

async function tokenKey(env: Env): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", enc.encode(env.BETTER_AUTH_SECRET), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("openpolsia-domain-cloudflare"), info: enc.encode("oauth-token") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}
async function encryptToken(env: Env, token: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await tokenKey(env), enc.encode(token)));
  return b64url(iv) + "." + b64url(ct);
}
async function decryptToken(env: Env, sealed: string): Promise<string | null> {
  try {
    const [iv, ct] = sealed.split(".");
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(iv) }, await tokenKey(env), fromB64url(ct));
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}

// --- Availability ---

function isAdminEmail(env: Env, email: string | null | undefined): boolean {
  const e = (email || "").trim().toLowerCase();
  return !!e && (env.ADMIN_EMAILS || "").split(",").map((x) => x.trim().toLowerCase()).includes(e);
}

/** Show the button: configured, and the OAuth client is public (or this is an admin, for testing). */
export function cloudflareConnectAvailable(env: Env, userEmail: string | null | undefined): boolean {
  if (!env.CF_OAUTH_CLIENT_ID || !env.CF_OAUTH_CLIENT_SECRET || !env.BETTER_AUTH_SECRET) return false;
  return env.CF_OAUTH_PUBLIC === "true" || isAdminEmail(env, userEmail);
}

function origin(env: Env): string {
  return (env.BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "");
}
/** Must be exactly the redirect URI registered for the OAuth client. */
export function redirectUri(env: Env): string {
  return origin(env) + "/api/domains/cloudflare/callback";
}
/** The app's domain page, with the result (and a waiting question's state). */
export function domainPageUrl(base: string, companyId: string, app: string, domainEnv: DomainEnv, code?: CfResultCode, state?: string, mail?: MailCfCode): string {
  const q = new URLSearchParams({ app });
  if (code) {
    q.set("env", domainEnv);
    q.set("domain_cf", code);
  }
  if (state) q.set("state", state);
  if (mail) q.set("mail_cf", mail);
  return `${base}/dashboard/${encodeURIComponent(companyId)}/domain?${q}`;
}
function backToDashboard(env: Env, companyId: string, app: string, domainEnv: DomainEnv, code: CfResultCode, state?: string, mail?: MailCfCode): string {
  return domainPageUrl(origin(env), companyId, app, domainEnv, code, state, mail);
}

/** What one sign-in sets up: the address it started from (`primary`: a
 *  domain row's hostname, or "*.<zone>" when only "*" was ticked) and the
 *  other ticked names of the same domain (namesFor). */
interface Setup {
  companyId: string;
  app: string;
  env: DomainEnv;
  primary: string;
  /** The domain row of the primary address (null: the primary is "*") */
  row: DomainRow | null;
  /** The zone when known (always for "*") */
  zone: string | null;
}

/** The setup a state row stands for, while it is still this company's;
 *  null when the address is gone or changed. */
async function setupOf(env: Env, st: Pick<StateRow, "company_id" | "app_name" | "env" | "hostname">): Promise<Setup | null> {
  if (st.hostname.startsWith("*.")) {
    const zone = st.hostname.slice(2);
    const w = await getWildcard(env.DB, zone, st.company_id);
    if (!w) return null;
    return { companyId: st.company_id, app: st.app_name, env: st.env, primary: st.hostname, row: null, zone };
  }
  const row = await getAppDomain(env.DB, st.company_id, st.app_name, st.env);
  if (!row || row.hostname !== st.hostname) return null;
  return { companyId: st.company_id, app: st.app_name, env: st.env, primary: row.hostname, row, zone: row.zone || null };
}

/** Every name this sign-in points to us in `zone`: the primary address,
 *  its bare domain (`withBare`), the preview address of the same app and
 *  "*" while they aren't working yet. */
async function namesFor(env: Env, s: Setup, zone: string, withBare: boolean): Promise<string[]> {
  const names: string[] = [];
  const add = (n: string | null | undefined) => {
    if (n && !names.includes(n)) names.push(n);
  };
  if (s.row) {
    add(s.row.hostname);
    if (withBare) add(bareOf({ hostname: s.row.hostname, zone, env: s.row.env }));
    if (envOf(s.row) === "production") {
      const pv = await getAppDomain(env.DB, s.companyId, s.app, "preview");
      if (pv && pv.zone === zone && !isActiveDomain(pv)) add(pv.hostname);
    }
  }
  const w = await getWildcard(env.DB, zone, s.companyId);
  if (w && (!s.row || !w.dns_ok_at || !w.verified_at)) add(wildcardName(zone));
  return names;
}

// --- State rows ---

interface StateRow {
  id: string;
  user_id: string;
  company_id: string;
  app_name: string;
  env: DomainEnv;
  hostname: string;
  /** authorize: before Cloudflare; replace: asking the founder; retry:
   *  Cloudflare refused, the token waits for "Try again" */
  purpose: "authorize" | "replace" | "retry" | "mail";
  verifier: string | null;
  token_enc: string | null;
  data: string | null;
  expires_at: string;
}

async function newState(
  env: Env,
  s: Omit<StateRow, "id" | "expires_at">,
  /** Keep this deadline (Try again: the token is held at most 10 minutes in all) */
  expiresAt?: string
): Promise<string> {
  const state = randomB64(32);
  const now = Date.now();
  const expires = expiresAt && Date.parse(expiresAt) > now ? expiresAt : new Date(now + STATE_TTL_MS).toISOString();
  await env.DB.prepare(
    `INSERT INTO domain_oauth_state (id, user_id, company_id, app_name, env, hostname, purpose, verifier, token_enc, data, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(await sha256(state), s.user_id, s.company_id, s.app_name, s.env, s.hostname, s.purpose, s.verifier, s.token_enc, s.data, expires, new Date(now).toISOString())
    .run();
  return state;
}

/** Take a state row (single use: it's deleted). null when unknown, expired,
 *  of another purpose, or of another user: those rows are NOT deleted, so
 *  the cron still revokes a waiting token when they expire (and another
 *  user can't burn the founder's question). */
async function takeState(env: Env, state: string, purpose: StateRow["purpose"], userId: string): Promise<StateRow | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) return null;
  return env.DB.prepare(`DELETE FROM domain_oauth_state WHERE id = ? AND purpose = ? AND user_id = ? AND expires_at > ? RETURNING *`)
    .bind(await sha256(state), purpose, userId, new Date().toISOString())
    .first<StateRow>();
}

async function peekState(env: Env, state: string, purpose: StateRow["purpose"], userId: string): Promise<StateRow | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) return null;
  const row = await env.DB.prepare(`SELECT * FROM domain_oauth_state WHERE id = ? AND purpose = ?`).bind(await sha256(state), purpose).first<StateRow>();
  if (!row || row.user_id !== userId || Date.parse(row.expires_at) < Date.now()) return null;
  return row;
}

// --- Cloudflare API with the founder's token ---

type ApiResult<T> = { ok: true; result: T } | { ok: false; status: number; code?: number; message: string };

async function cfApi<T>(token: string, method: string, path: string, body?: unknown): Promise<ApiResult<T>> {
  try {
    const res = await fetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json().catch(() => null)) as { success?: boolean; result?: T; errors?: { code?: number; message?: string }[] } | null;
    if (!res.ok || !data?.success) {
      const err = data?.errors?.[0];
      console.log("cloudflare oauth api error", method, path.split("?")[0].replace(/[0-9a-f]{32}/g, ":id"), res.status, err?.code);
      return { ok: false, status: res.status, code: err?.code, message: String(err?.message || `Cloudflare returned ${res.status}`).slice(0, 200) };
    }
    return { ok: true, result: data.result as T };
  } catch (e) {
    return { ok: false, status: 0, message: "Couldn't reach Cloudflare." };
  }
}

interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
  ttl?: number;
  priority?: number;
  /** Set by Cloudflare: read_only for records another product manages (a
   *  Worker's custom domain has origin_worker_id too) */
  meta?: { read_only?: boolean; origin_worker_id?: string } | null;
}

/** A record at one of our names that is in the way (shown to the founder;
 *  kept whole so it can be put back if making ours fails). */
export interface Conflict {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
  ttl?: number;
}

interface Plan {
  zoneId: string;
  zone: string;
  /** Names to point to us (www address, and the bare domain when it applies) */
  names: string[];
  /** Names that already point to us (nothing to do) */
  done: string[];
  /** Our records that are proxied (orange cloud): set to DNS only */
  unproxy: string[];
  conflicts: Conflict[];
  /** Names with a read-only record (a Worker's custom domain): never touched */
  locked?: string[];
  /** The account of the zone (for the dashboard links and the Worker list) */
  accountId?: string;
  /** Which Worker holds which locked name (only after "Find the Worker") */
  workers?: WorkerName[];
}

/** A Workers Custom Domain on one of our names: the hostname and the
 *  Worker's name. Only read, to tell the founder where to remove it. */
export interface WorkerName {
  hostname: string;
  service: string;
}

const isOurs = (r: DnsRecord) => r.type === "CNAME" && r.content.toLowerCase().replace(/\.$/, "") === CNAME_TARGET;
const isAddress = (r: { type: string }) => r.type === "A" || r.type === "AAAA" || r.type === "CNAME";
const cleanNs = (n: string) => String(n || "").trim().toLowerCase().replace(/\.$/, "");

/** A record Cloudflare doesn't let anyone edit or delete (a Worker's custom
 *  domain, or another product's): we leave it and say where it comes from. */
export function isLockedRecord(r: { meta?: { read_only?: boolean; origin_worker_id?: string } | null }): boolean {
  return !!r.meta && (r.meta.read_only === true || (typeof r.meta.origin_worker_id === "string" && r.meta.origin_worker_id !== ""));
}

/** Cloudflare's refusal says the record is read-only or managed elsewhere
 *  (a Worker's custom domain). */
export function isLockedError(message: string): boolean {
  return /read[\s_-]?only|managed by (a )?workers?\b|origin[\s_]worker|workers? custom domain/i.test(message || "");
}

/** Cloudflare's error text, safe to show: one line, no markup or control
 *  characters, at most 160 characters. Still untrusted (escaped on render). */
export function cleanCfMessage(message: unknown): string {
  return String(message ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

/** The domain really runs on this zone: the zone is active, and every
 *  nameserver the internet uses for the domain (over DNS-over-HTTPS) is one
 *  of the zone's. */
export function zoneIsProof(zone: { status?: string; name_servers?: string[] }, liveNameservers: string[]): boolean {
  const mine = new Set((zone.name_servers || []).map(cleanNs).filter(Boolean));
  const live = liveNameservers.map(cleanNs).filter(Boolean);
  return zone.status === "active" && mine.size > 0 && live.length > 0 && live.every((n) => mine.has(n));
}

/** Our own check before sending the founder to Cloudflare: the domain's
 *  nameservers are Cloudflare's. */
export async function usesCloudflare(hostname: string): Promise<boolean> {
  const z = await findZone(hostname);
  return z.found && detectProvider(z.nameservers) === "cloudflare";
}

/** `withBare`: the bare domain is ours to point (added for this address);
 *  else only the website address is planned (a bare domain that was stopped
 *  or is in use elsewhere is never touched). */
async function planRecords(
  env: Env,
  token: string,
  setup: Setup,
  withBare: boolean,
  /** The token may read Worker domains ("Find the Worker"): name the Worker
   *  that holds a locked name (read only, nothing is changed) */
  findWorkers = false
): Promise<{ ok: true; plan: Plan } | { ok: false; code: CfResultCode; error?: string }> {
  const live = await findZone(setup.zone || setup.primary.replace(/^\*\./, ""));
  const zone = live.zone;
  const zones = await cfApi<{ id: string; name: string; status?: string; name_servers?: string[]; account?: { id?: string } }[]>(
    token,
    "GET",
    `/zones?name=${encodeURIComponent(zone)}&per_page=5`
  );
  // 401: the token no longer works (it expired): sign in again
  if (!zones.ok) return { ok: false, code: zones.status === 401 ? "expired" : zones.status === 403 ? "zone_not_found" : "failed", error: cleanCfMessage(zones.message) };
  const z = zones.result.find((x) => String(x.name).toLowerCase() === zone);
  if (!z) return { ok: false, code: "zone_not_found" };
  // In the account, but not what the internet uses: nothing is created
  if (!live.found || !zoneIsProof(z, live.nameservers)) return { ok: false, code: "zone_not_active" };
  const names = await namesFor(env, setup, zone, withBare);
  const accountId = typeof z.account?.id === "string" && ACCOUNT_RE.test(z.account.id) ? z.account.id : undefined;
  const plan: Plan = { zoneId: z.id, zone, names, done: [], unproxy: [], conflicts: [], locked: [], accountId };
  for (const name of names) {
    const recs = await cfApi<DnsRecord[]>(token, "GET", `/zones/${encodeURIComponent(z.id)}/dns_records?name=${encodeURIComponent(name)}&per_page=50`);
    if (!recs.ok) return { ok: false, code: recs.status === 401 ? "expired" : "failed", error: cleanCfMessage(recs.message) };
    const atName = recs.result.filter((r) => String(r.name).toLowerCase() === name);
    const ours = atName.find(isOurs);
    if (ours) {
      plan.done.push(name);
      if (ours.proxied) plan.unproxy.push(String(ours.id).slice(0, 64));
      // Our CNAME plus a leftover A/AAAA can't both exist; nothing else to do
      continue;
    }
    // A Worker's custom domain (read-only): its DNS record can't be touched.
    // The founder removes it from the Worker (the guided step, see 5).
    if (atName.some((r) => isAddress(r) && isLockedRecord(r))) {
      plan.locked!.push(name);
      continue;
    }
    for (const r of atName) {
      if (isAddress(r)) {
        plan.conflicts.push({
          id: String(r.id).slice(0, 64),
          type: r.type,
          name: String(r.name).slice(0, 253),
          content: String(r.content).slice(0, 253),
          proxied: !!r.proxied,
          ttl: typeof r.ttl === "number" ? r.ttl : 1,
        });
      }
    }
  }
  if (findWorkers && plan.locked!.length) {
    const w = await workerNamesOn(token, plan, plan.locked!);
    if (!w.ok && w.status === 401) return { ok: false, code: "expired" };
    // Refused (the scope wasn't granted after all) or any other error: the
    // Worker stays unnamed, the founder gets the same steps with a general link
    if (w.ok) plan.workers = w.result;
  }
  return { ok: true, plan };
}

/** Cloudflare account ids: 32 hex characters (anything else: no link to it) */
const ACCOUNT_RE = /^[0-9a-f]{32}$/;
/** Worker names Cloudflare allows (anything else isn't named or linked) */
const WORKER_NAME_RE = /^[A-Za-z0-9_-]{1,100}$/;

/** Read only: the Worker custom domains on exactly these names of this
 *  zone, as hostname and Worker name; anything else the account has is
 *  skipped. GET only: no Workers endpoint is ever written to. */
async function workerNamesOn(token: string, plan: Plan, names: string[]): Promise<ApiResult<WorkerName[]>> {
  const out: WorkerName[] = [];
  if (!plan.accountId) return { ok: true, result: out };
  for (const name of names) {
    const q = new URLSearchParams({ hostname: name, zone_id: plan.zoneId });
    const r = await cfApi<{ hostname?: unknown; service?: unknown; zone_id?: unknown }[]>(token, "GET", `/accounts/${encodeURIComponent(plan.accountId)}/workers/domains?${q}`);
    if (!r.ok) return r;
    for (const d of r.result || []) {
      if (String(d.hostname || "").toLowerCase() !== name || d.zone_id !== plan.zoneId || typeof d.service !== "string" || !WORKER_NAME_RE.test(d.service)) continue;
      if (!out.some((x) => x.hostname === name && x.service === d.service)) out.push({ hostname: name, service: d.service });
    }
  }
  return { ok: true, result: out };
}

/** The dashboard page with a Worker's domains, where the founder removes
 *  them: the Worker's settings (the #domains fragment is only a hint; the
 *  page opens either way). */
export function workerDomainsUrl(accountId: string, service: string): string {
  return `${DASH}/${encodeURIComponent(accountId)}/workers/services/view/${encodeURIComponent(service)}/production/settings#domains`;
}

/** Workers & Pages in the founder's account; without a known account, the
 *  dashboard's own account picker (?to=/:account/..., as Cloudflare's docs link it). */
export function workersHomeUrl(accountId?: string): string {
  return accountId && ACCOUNT_RE.test(accountId) ? `${DASH}/${accountId}/workers-and-pages` : `${DASH}/?to=/:account/workers-and-pages`;
}

const ourRecord = (name: string) => ({ type: "CNAME", name, content: CNAME_TARGET, proxied: false, ttl: 1, comment: "OpenPolsia" });

/** What applyPlan did: the result, Cloudflare's own words when it refused,
 *  and the names that are locked (a Worker's custom domain). */
interface Applied {
  code: CfResultCode;
  error?: string;
  locked: string[];
  /** bare_failed: the name Cloudflare refused */
  name?: string;
}

/** Make the records. mode "ask": stop when something is in the way;
 *  "replace": replace what's in the way (the old record is deleted right
 *  before ours is made, and put back if ours fails); "keep": leave what's in
 *  the way and only fill the free names. Locked names are never touched:
 *  the website address locked means nothing is done; the bare domain locked
 *  means www is done without it. When only the bare domain is refused, www
 *  is still finished (proven, its hostname made) and the result says so. */
async function applyPlan(env: Env, token: string, setup: Setup, plan: Plan, mode: "ask" | "replace" | "keep"): Promise<Applied> {
  const primary = setup.primary;
  const locked = new Set((plan.locked || []).map((n) => n.toLowerCase()));
  const out = (code: CfResultCode, error?: string): Applied => ({ code, error: error || undefined, locked: [...locked], ...(failedName ? { name: failedName } : {}) });
  /** The other name Cloudflare refused (not read-only) */
  let failedName: string | null = null;
  if (locked.has(primary)) return out("worker_domain");
  if (plan.conflicts.length && mode === "ask") return out("replace");
  const zid = encodeURIComponent(plan.zoneId);
  for (const id of plan.unproxy || []) {
    const r = await cfApi(token, "PATCH", `/zones/${zid}/dns_records/${encodeURIComponent(id)}`, { proxied: false });
    if (!r.ok) return r.status === 401 ? out("expired") : out("records_failed", cleanCfMessage(r.message) || "Cloudflare refused the change.");
  }
  const ready = new Set(plan.done);
  const names = plan.names.filter((n) => !locked.has(n));
  const inTheWay = (name: string) => plan.conflicts.filter((c) => c.name.toLowerCase() === name);
  /** The bare domain refused (not read-only): Cloudflare's words; www goes on */
  let bareError: string | null = null;
  /** Cloudflare refused for `name`. Returns the result to stop with, or null
   *  to go on without that name: a read-only record makes it locked; the
   *  bare domain refused for another reason is remembered (bareError). */
  const refused = (name: string, res: { status: number; message: string }): Applied | null => {
    if (res.status === 401) return out("expired");
    if (isLockedError(res.message)) {
      locked.add(name);
      return name === primary ? out("worker_domain") : null;
    }
    const why = cleanCfMessage(res.message) || "Cloudflare refused the change.";
    if (name === primary) return out("records_failed", why);
    bareError = why;
    failedName ||= name;
    return null;
  };
  // Free names first: nothing to undo there
  for (const name of names) {
    if (ready.has(name) || inTheWay(name).length) continue;
    const r = await cfApi(token, "POST", `/zones/${zid}/dns_records`, ourRecord(name));
    if (r.ok) {
      ready.add(name);
      continue;
    }
    const stop = refused(name, r);
    if (stop) return stop;
  }
  if (mode === "replace") {
    for (const name of names) {
      const old = inTheWay(name);
      if (ready.has(name) || locked.has(name) || !old.length) continue;
      // A CNAME can't sit next to other records with the same name, so the
      // old ones go first; when ours then fails, they come back
      const deleted: Conflict[] = [];
      let failure: { status: number; message: string } | null = null;
      for (const c of old) {
        const d = await cfApi(token, "DELETE", `/zones/${zid}/dns_records/${encodeURIComponent(c.id)}`);
        if (!d.ok && d.status !== 404) {
          failure = d;
          break;
        }
        deleted.push(c);
      }
      if (failure === null) {
        const r = await cfApi(token, "POST", `/zones/${zid}/dns_records`, ourRecord(name));
        if (!r.ok) failure = r;
      }
      if (failure !== null) {
        for (const c of deleted) {
          const back = await cfApi(token, "POST", `/zones/${zid}/dns_records`, { type: c.type, name: c.name, content: c.content, proxied: !!c.proxied, ttl: c.ttl || 1 });
          if (!back.ok) console.log("cloudflare connect: putting an old record back failed", c.type);
        }
        const stop = refused(name, failure);
        if (stop) return stop;
        continue;
      }
      ready.add(name);
    }
  }
  await finish(env, setup, plan.zone, ready, mode);
  if (ready.has(primary) && names.every((n) => ready.has(n) || locked.has(n) || (n !== primary && bareError !== null))) {
    if (bareError !== null) return out("bare_failed", bareError);
    return out(locked.size ? "worker_bare" : "done");
  }
  return out(ready.size ? "kept" : "denied");
}

/** The zone check passed (proof of ownership); the records that point to us
 *  are in `ready`. Mark the domain proven, create or refresh its custom
 *  hostname, and the bare domain's when its record is ours. When the founder
 *  chose to keep the bare domain's own records, it is not used. */
async function finish(env: Env, setup: Setup, zone: string, ready: Set<string>, mode: "ask" | "replace" | "keep") {
  const now = new Date().toISOString();
  /** A domain row of this company in the proven zone: proven, set up with Cloudflare, followed at Cloudflare */
  const prove = async (hostname: string) => {
    await env.DB.prepare(
      `UPDATE custom_domain SET setup_method = 'cloudflare', zone = COALESCE(zone, ?), provider = 'cloudflare', verified_at = COALESCE(verified_at, ?), updated_at = ? WHERE hostname = ? AND company_id = ?`
    )
      .bind(zone, now, now, hostname, setup.companyId)
      .run();
    const fresh = await env.DB.prepare(`SELECT * FROM custom_domain WHERE hostname = ? AND company_id = ?`).bind(hostname, setup.companyId).first<DomainRow>();
    return fresh ? ((await refreshDomain(env, fresh, true)) as DomainRow | null) || fresh : null;
  };
  // "*": made now, or at least the zone is proven for this company
  const w = await getWildcard(env.DB, zone, setup.companyId);
  if (w) {
    if (ready.has(wildcardName(zone))) await markWildcardDone(env, zone, setup.companyId);
    else await markWildcardProven(env, zone, setup.companyId, "cloudflare");
  }
  // The preview address of the same app, when its record was made now
  if (setup.row && envOf(setup.row) === "production") {
    const pv = await getAppDomain(env.DB, setup.companyId, setup.app, "preview");
    if (pv && ready.has(pv.hostname)) await prove(pv.hostname);
  }
  if (!setup.row) return;
  const row = setup.row;
  const refreshed = await prove(row.hostname);
  if (!refreshed) return;
  const bare = bareOf({ hostname: refreshed.hostname, zone, env: refreshed.env });
  if (!bare) return;
  const existing = await getAlias(env.DB, refreshed.hostname);
  if (ready.has(bare)) {
    if (existing && !existing.verified_at) await markAliasVerified(env.DB, existing.hostname);
    // Our record is there now: its Cloudflare hostname can be made right away
    const r = await addBareDomain(env, { ...refreshed, zone }, { verified: true, pointed: true });
    if (!r.ok) console.log("bare domain after cloudflare connect failed", r.status);
  } else if (mode === "keep" && existing && existing.hostname === bare) {
    await releaseAlias(env, existing, true);
  }
}

/** Revoke the founder's token (best effort; it would expire anyway). */
async function revokeToken(env: Env, token: string) {
  try {
    const res = await fetch(REVOKE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token,
        token_type_hint: "access_token",
        client_id: env.CF_OAUTH_CLIENT_ID || "",
        client_secret: env.CF_OAUTH_CLIENT_SECRET || "",
      }),
    });
    if (!res.ok) console.log("cloudflare oauth revoke failed", res.status);
  } catch (e) {
    console.log("cloudflare oauth revoke failed", String(e).slice(0, 80));
  }
}

/** Expired sign-ins: revoke a token that was waiting for the founder's
 *  answer, then delete the rows. (The 15-minute cron.) */
export async function cleanupOAuthStates(env: Env): Promise<void> {
  const now = new Date().toISOString();
  const { results } = await env.DB.prepare(`SELECT id, token_enc FROM domain_oauth_state WHERE expires_at < ? LIMIT 50`)
    .bind(now)
    .all<{ id: string; token_enc: string | null }>();
  for (const r of results || []) {
    const token = r.token_enc ? await decryptToken(env, r.token_enc) : null;
    if (token) await revokeToken(env, token);
    await env.DB.prepare(`DELETE FROM domain_oauth_state WHERE id = ?`).bind(r.id).run();
  }
}

// --- Routes ---

/** GET /api/domains/cloudflare/start?company=&app=[&find=1] (the owner,
 *  checked by the caller). `find`: the founder chose "Find the Worker", so
 *  this sign-in also asks for the read-only Workers scope. */
export async function startConnect(
  env: Env,
  userId: string,
  /** The address it starts from: a domain row, or "*.<zone>" (hostname) when only "*" was ticked */
  row: Pick<DomainRow, "company_id" | "app_name" | "env" | "hostname">,
  /** keep: with find, the guided step's waiting "retry" state. It goes
   *  along (sealed) so a cancel at Cloudflare brings the step back; it is
   *  revoked once the new sign-in works. Only this founder's state for
   *  this same address is kept. */
  opts: { find?: boolean; keep?: string | null } = {}
): Promise<Response> {
  const verifier = randomB64(48);
  const challenge = await sha256(verifier);
  let data: { find: true; keep?: string } | null = opts.find ? { find: true } : null;
  if (data && opts.keep) {
    const prev = await peekState(env, opts.keep, "retry", userId);
    if (prev && prev.company_id === row.company_id && prev.app_name === row.app_name && prev.env === envOf(row) && prev.hostname === row.hostname) {
      data.keep = await encryptToken(env, opts.keep);
    }
  }
  const state = await newState(env, {
    user_id: userId,
    company_id: row.company_id,
    app_name: row.app_name,
    env: envOf(row),
    hostname: row.hostname,
    purpose: "authorize",
    verifier,
    token_enc: null,
    data: data ? JSON.stringify(data) : null,
  });
  const q = new URLSearchParams({
    response_type: "code",
    client_id: env.CF_OAUTH_CLIENT_ID!,
    redirect_uri: redirectUri(env),
    scope: opts.find ? `${SCOPES} ${WORKERS_SCOPE}` : SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return Response.redirect(`${AUTHORIZE_URL}?${q}`, 302);
}

/** GET /api/domains/cloudflare/callback (signed in). Returns where to send the founder. */
export async function handleCallback(env: Env, url: URL, userId: string): Promise<string> {
  const state = url.searchParams.get("state") || "";
  const st = (await takeState(env, state, "authorize", userId)) || (await takeState(env, state, "mail", userId));
  if (!st) return `${origin(env)}/dashboard?domain_cf=expired`;
  // Email records: their own path (no Worker step, no replace question)
  if (st.purpose === "mail") return mailCallback(env, url, st, userId);
  const back = (code: CfResultCode, state?: string) => backToDashboard(env, st.company_id, st.app_name, st.env, code, state);
  let d: { find?: unknown; keep?: unknown } = {};
  try {
    d = JSON.parse(st.data || "{}") || {};
  } catch {}
  // "Find the Worker": the guided step's state that waits meanwhile
  const keep = typeof d.keep === "string" ? await decryptToken(env, d.keep) : null;
  /** Cancelled or refused at Cloudflare: back to the guided step while its
   *  state still waits (this founder's, not expired), else `code` */
  const backOr = async (code: CfResultCode) => {
    const prev = keep ? await peekState(env, keep, "retry", userId) : null;
    const was = prev ? retryData(prev)?.result : undefined;
    return prev && was ? back(was, keep!) : back(code);
  };
  if (url.searchParams.get("error")) return backOr("denied");
  const code = url.searchParams.get("code") || "";
  if (!code || code.length > 2048) return backOr("failed");

  // The address must still be this founder's, for the same app
  const setup = await setupOf(env, st);
  const owner = setup ? await env.DB.prepare(`SELECT id FROM "company" WHERE id = ? AND user_id = ?`).bind(st.company_id, userId).first() : null;
  if (!owner) {
    if (keep) await dropWaiting(env, userId, keep);
    return back("expired");
  }

  const { token, granted } = await exchangeCode(env, code, st.verifier);
  if (!token) return backOr("token_failed");
  // The new sign-in works: the token that waited isn't needed anymore
  if (keep) await dropWaiting(env, userId, keep);

  // The "Find the Worker" sign-in: the Worker domains are listed only when
  // the scope was granted (and either way it isn't offered again: it would
  // ask the same)
  const looked = d.find === true;
  const find = looked && (granted === null || granted.includes(WORKERS_SCOPE));
  const o = await proceed(env, { ...st, find, looked }, token, { mode: "ask" });
  return backToDashboard(env, st.company_id, st.app_name, st.env, o.result, o.state, o.mail);
}

/** The authorization code for an access token (null when Cloudflare
 *  refused), and the scopes Cloudflare granted when it says (a founder may
 *  decline some). */
async function exchangeCode(env: Env, code: string, verifier: string | null): Promise<{ token: string | null; granted: string[] | null }> {
  let token: string | null = null;
  let granted: string[] | null = null;
  try {
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri(env),
        client_id: env.CF_OAUTH_CLIENT_ID || "",
        client_secret: env.CF_OAUTH_CLIENT_SECRET || "",
        code_verifier: verifier || "",
      }),
    });
    const data = (await res.json().catch(() => null)) as { access_token?: unknown; scope?: unknown } | null;
    if (res.ok && typeof data?.access_token === "string") token = data.access_token;
    else console.log("cloudflare oauth token exchange failed", res.status);
    if (typeof data?.scope === "string") granted = data.scope.split(/[\s,]+/);
    else if (Array.isArray(data?.scope)) granted = data.scope.map(String);
  } catch (e) {
    console.log("cloudflare oauth token exchange failed", String(e).slice(0, 80));
  }
  return { token, granted };
}

// --- Email on the founder's own domain (purpose "mail") ---

/** Result codes in the redirect back to the domain page (mail_cf=...). */
export type MailCfCode = "done" | "partial" | "denied" | "expired" | "not_cloudflare" | "claim_failed" | "zone_not_found" | "zone_not_active" | "token_failed" | "records_failed" | "failed";

export function mailPageUrl(base: string, companyId: string, code?: MailCfCode): string {
  const q = new URLSearchParams({ app: MAIN_APP });
  if (code) q.set("mail_cf", code);
  return `${base}/dashboard/${encodeURIComponent(companyId)}/domain?${q}`;
}

/** GET /api/domains/cloudflare/mail-start?company= (the owner and the plan
 *  checked by the caller). */
export async function startMailConnect(env: Env, userId: string, companyId: string, domain: string, opts: { claim?: { localPart: string } } = {}): Promise<Response> {
  const verifier = randomB64(48);
  const state = await newState(env, {
    user_id: userId,
    company_id: companyId,
    app_name: MAIN_APP,
    env: "production",
    hostname: domain,
    purpose: "mail",
    verifier,
    token_enc: null,
    // A claim: take over another company's unverified claim once the zone proves the domain is this founder's
    data: opts.claim ? JSON.stringify({ claim: true, localPart: opts.claim.localPart }) : null,
  });
  const q = new URLSearchParams({
    response_type: "code",
    client_id: env.CF_OAUTH_CLIENT_ID!,
    redirect_uri: redirectUri(env),
    scope: SCOPES,
    state,
    code_challenge: await sha256(verifier),
    code_challenge_method: "S256",
  });
  return Response.redirect(`${AUTHORIZE_URL}?${q}`, 302);
}

async function mailCallback(env: Env, url: URL, st: StateRow, userId: string): Promise<string> {
  const back = (code: MailCfCode) => mailPageUrl(origin(env), st.company_id, code);
  if (url.searchParams.get("error")) return back("denied");
  const code = url.searchParams.get("code") || "";
  if (!code || code.length > 2048) return back("failed");
  const owner = await env.DB.prepare(`SELECT id FROM "company" WHERE id = ? AND user_id = ?`).bind(st.company_id, userId).first();
  if (!owner) return back("expired");
  const { token } = await exchangeCode(env, code, st.verifier);
  if (!token) return back("token_failed");
  try {
    let claim: { claim?: unknown; localPart?: unknown } = {};
    try {
      claim = JSON.parse(st.data || "{}") || {};
    } catch {}
    if (claim.claim === true) {
      // The same zone check as for the records, before anything changes
      const z = await mailZone(token, st.hostname);
      if (!z.ok) return back(z.code);
      const made = await createMailDomain(env, st.company_id, { domain: st.hostname, localPart: claim.localPart }, { proven: true });
      if (!made.ok) return back("claim_failed");
    }
    return back((await applyMailRecords(env, token, st.company_id, st.hostname)).code);
  } finally {
    await revokeToken(env, token);
  }
}

/** The founder's zone for the email domain, only when it proves the domain
 *  is theirs: active, and the nameservers the internet uses are its own
 *  (zoneIsProof, as for website domains). */
async function mailZone(token: string, domain: string): Promise<{ ok: true; id: string } | { ok: false; code: MailCfCode; error?: string }> {
  const live = await findZone(domain);
  const zones = await cfApi<{ id: string; name: string; status?: string; name_servers?: string[] }[]>(token, "GET", `/zones?name=${encodeURIComponent(domain)}&per_page=5`);
  if (!zones.ok) return { ok: false, code: zones.status === 401 ? "expired" : zones.status === 403 ? "zone_not_found" : "failed", error: cleanCfMessage(zones.message) };
  const z = zones.result.find((x) => String(x.name).toLowerCase() === domain);
  if (!z) return { ok: false, code: "zone_not_found" };
  if (!live.found || live.zone !== domain || !zoneIsProof(z, live.nameservers)) return { ok: false, code: "zone_not_active" };
  return { ok: true, id: z.id };
}

/** With the founder's token: the zone must be the email domain and really
 *  in use (zoneIsProof), then the records Resend asks for are made where
 *  nothing else is (planMailRecords), and Resend is asked to verify. */
export async function applyMailRecords(env: Env, token: string, companyId: string, domain: string): Promise<{ code: MailCfCode; left: number; error?: string }> {
  const row = await getMailDomain(env.DB, companyId);
  if (!row || row.domain !== domain || row.status === "failed" || !row.resend_domain_id) return { code: "expired", left: 0 };
  const z = await mailZone(token, domain);
  if (!z.ok) return { code: z.code, left: 0, error: z.error };
  const zid = encodeURIComponent(z.id);
  const wanted = storedRecords(row);
  const existing = new Map<string, ExistingRecord[]>();
  for (const name of new Set(wanted.map((w) => w.fqdn))) {
    const recs = await cfApi<DnsRecord[]>(token, "GET", `/zones/${zid}/dns_records?name=${encodeURIComponent(name)}&per_page=100`);
    if (!recs.ok) return { code: recs.status === 401 ? "expired" : "failed", left: 0, error: cleanCfMessage(recs.message) };
    existing.set(
      name,
      recs.result.map((r) => ({ type: String(r.type), name: String(r.name), content: String(r.content), ...(typeof r.priority === "number" ? { priority: r.priority } : {}) }))
    );
  }
  const plan = planMailRecords(domain, wanted, (n) => existing.get(n) || []);
  for (const w of plan.create) {
    const r = await cfApi(token, "POST", `/zones/${zid}/dns_records`, {
      type: w.type,
      name: w.fqdn,
      content: w.value,
      ttl: 1,
      comment: "OpenPolsia",
      ...(w.type === "MX" ? { priority: typeof w.priority === "number" ? w.priority : 10 } : {}),
      ...(w.type === "CNAME" ? { proxied: false } : {}),
    });
    if (!r.ok) return { code: r.status === 401 ? "expired" : "records_failed", left: plan.left.length, error: cleanCfMessage(r.message) };
  }
  if (env.RESEND_API_KEY) await startVerify(env.RESEND_API_KEY, row.resend_domain_id);
  return { code: plan.left.length ? "partial" : "done", left: plan.left.length };
}

/** What a Cloudflare attempt ended with: the result, and the state of a
 *  question that waits (replace) or of a "Try again" that can reuse the token. */
export interface CfOutcome {
  result: CfResultCode;
  state?: string;
  /** Cloudflare's own words (cleaned) when it refused */
  error?: string;
  /** Names attached to a Worker (read-only records) */
  locked?: string[];
  /** worker_domain / worker_bare: what the page needs for the guided step */
  help?: WorkerHelp;
  /** bare_failed: the name Cloudflare refused */
  name?: string;
  /** The email records were added too: their result */
  mail?: MailCfCode;
}

/** The guided step when names are attached to a Worker: which Worker (when
 *  known), where to remove them in Cloudflare's dashboard, and whether the
 *  page can watch for them to be removed. */
export interface WorkerHelp {
  /** Only after "Find the Worker": each Worker with its locked names and a
   *  link to its domains in the dashboard */
  workers: { service: string; hostnames: string[]; url: string }[];
  /** Workers & Pages in the founder's account (always shown) */
  workersUrl: string;
  /** "Find the Worker" may be offered (this token didn't come from it) */
  canFind: boolean;
  /** The page may poll /check: these names were seen as a Worker's records
   *  (a name refused as read-only without that mark can't be watched) */
  watch: boolean;
}

/** What a "retry" state keeps besides the token (no secrets: names, ids of
 *  the founder's own zone and account, and Worker names to show them) */
interface RetryData {
  result?: CfResultCode;
  error?: string | null;
  /** bare_failed: the name Cloudflare refused */
  name?: string;
  locked?: string[];
  /** The proven zone, for /check */
  zoneId?: string;
  accountId?: string;
  workers?: WorkerName[];
  /** Locked names whose Worker record we saw: /check watches these */
  watch?: string[];
  /** The token may read Worker domains ("Find the Worker", scope granted) */
  find?: boolean;
  /** The token came from "Find the Worker" (scope granted or not) */
  looked?: boolean;
}

const WORKER_CODES = new Set<CfResultCode>(["worker_domain", "worker_bare"]);
/** /check: at most one look at Cloudflare per state this often */
const CHECK_EVERY_MS = 2000;

function workerHelp(d: RetryData): WorkerHelp {
  const locked = d.locked || [];
  const groups = new Map<string, string[]>();
  for (const w of d.workers || []) {
    if (!locked.includes(w.hostname) || !WORKER_NAME_RE.test(w.service)) continue;
    const list = groups.get(w.service) || [];
    if (!list.includes(w.hostname)) list.push(w.hostname);
    groups.set(w.service, list);
  }
  const account = d.accountId && ACCOUNT_RE.test(d.accountId) ? d.accountId : undefined;
  return {
    workers: [...groups].map(([service, hostnames]) => ({ service, hostnames, url: account ? workerDomainsUrl(account, service) : workersHomeUrl() })),
    workersUrl: workersHomeUrl(account),
    canFind: !d.looked,
    watch: (d.watch || []).some((n) => locked.includes(n)),
  };
}

type Ctx = Pick<StateRow, "user_id" | "company_id" | "app_name" | "env" | "hostname"> & {
  /** The deadline of the token's first wait: a question or a Try again
   *  never holds the token longer than 10 minutes in all */
  deadline?: string;
  /** The token may read Worker domains ("Find the Worker", scope granted) */
  find?: boolean;
  /** The token came from "Find the Worker" (scope granted or not) */
  looked?: boolean;
};

/** At confirm time, only the names this setup still uses: the founder may
 *  have stopped using the bare domain while the question waited. */
async function stillUsed(env: Env, setup: Setup, plan: Plan): Promise<Plan> {
  const now = await namesFor(env, setup, plan.zone, !!setup.row && !!(await getAlias(env.DB, setup.row.hostname)));
  const used = (n: string) => now.includes(n.toLowerCase());
  return {
    ...plan,
    names: plan.names.filter(used),
    done: plan.done.filter(used),
    conflicts: plan.conflicts.filter((c) => used(c.name)),
    locked: (plan.locked || []).filter(used),
    workers: (plan.workers || []).filter((w) => used(w.hostname)),
  };
}

/** With the founder's token: plan (unless the plan is given), make the
 *  records, and either keep the token for the next question (replace, or a
 *  retry after Cloudflare refused) or revoke it. */
async function proceed(env: Env, ctx: Ctx, token: string, opts: { plan?: Plan; mode: "ask" | "replace" | "keep" }): Promise<CfOutcome> {
  let keepToken = false;
  const wait = async (purpose: "replace" | "retry", data: unknown) => {
    keepToken = true;
    return newState(
      env,
      {
        user_id: ctx.user_id,
        company_id: ctx.company_id,
        app_name: ctx.app_name,
        env: ctx.env,
        hostname: ctx.hostname,
        purpose,
        verifier: null,
        token_enc: await encryptToken(env, token),
        data: JSON.stringify(data),
      },
      ctx.deadline
    );
  };
  try {
    // The address must still be this founder's, for the same app
    const setup = await setupOf(env, ctx);
    if (!setup) return { result: "expired" };
    let plan = opts.plan ? await stillUsed(env, setup, opts.plan) : undefined;
    const flags = { find: !!ctx.find, looked: !!ctx.looked };
    if (!plan) {
      // The bare domain only when it's ours to point (added for this address)
      const p = await planRecords(env, token, setup, !!setup.row && !!(await getAlias(env.DB, setup.row.hostname)), !!ctx.find);
      // Cloudflare refused to show the zone or its records: its own words,
      // and Try again with the same token (a zone problem needs a new sign-in)
      if (!p.ok && p.code === "failed") {
        const state = await wait("retry", { result: "failed", error: p.error || null, locked: [], ...flags } satisfies RetryData);
        return { result: "failed", state, error: p.error };
      }
      if (!p.ok) return { result: p.code };
      plan = p.plan;
    }
    const applied = await applyPlan(env, token, setup, plan, opts.mode);
    // Ask first. The token waits (encrypted) for at most 10 minutes.
    if (applied.code === "replace") return { result: "replace", state: await wait("replace", { ...plan, ...flags }) };
    // Email on this domain waiting for its records: the same sign-in adds
    // them (not when Cloudflare refused or the token stopped working)
    const mail = MAIL_SKIP.has(applied.code) ? undefined : await mailToo(env, token, ctx.company_id, plan.zone);
    if (RETRYABLE.has(applied.code)) {
      const data: RetryData = {
        result: applied.code,
        error: applied.error || null,
        name: applied.name,
        locked: applied.locked,
        zoneId: plan.zoneId,
        accountId: plan.accountId,
        workers: (plan.workers || []).filter((w) => applied.locked.includes(w.hostname)),
        watch: (plan.locked || []).filter((n) => applied.locked.includes(n)),
        ...flags,
      };
      const state = await wait("retry", data);
      return { result: applied.code, state, error: applied.error, locked: applied.locked, name: applied.name, mail, ...(WORKER_CODES.has(applied.code) ? { help: workerHelp(data) } : {}) };
    }
    return { result: applied.code, mail };
  } finally {
    if (!keepToken) await revokeToken(env, token);
  }
}

/** After these the email records aren't tried (the token or Cloudflare said no). */
const MAIL_SKIP = new Set<CfResultCode>(["expired", "records_failed", "failed"]);

/** The email records of the company's email domain when it is this zone
 *  and still waiting for them (the zone check runs again in applyMailRecords). */
async function mailToo(env: Env, token: string, companyId: string, zone: string): Promise<MailCfCode | undefined> {
  const row = await getMailDomain(env.DB, companyId).catch(() => null);
  if (!row || row.domain !== zone || row.status !== "pending" || !row.resend_domain_id) return undefined;
  return (await applyMailRecords(env, token, companyId, zone)).code;
}

function retryData(st: StateRow): RetryData | null {
  try {
    const d = JSON.parse(st.data || "{}");
    return d && typeof d === "object" ? (d as RetryData) : null;
  } catch {
    return null;
  }
}

/** GET /api/domains/cloudflare/pending?state=: the waiting question (no
 *  token): what's in the way (replace), or what Cloudflare said (retry). */
export async function pendingInfo(
  env: Env,
  userId: string,
  state: string
): Promise<{
  purpose: "replace" | "retry";
  hostname: string;
  conflicts: Conflict[];
  locked: string[];
  result?: CfResultCode;
  error?: string | null;
  name?: string;
  help?: WorkerHelp;
} | null> {
  const st = (await peekState(env, state, "replace", userId)) || (await peekState(env, state, "retry", userId));
  if (!st) return null;
  try {
    if (st.purpose === "replace") {
      const plan = JSON.parse(st.data || "") as Plan;
      return {
        purpose: "replace",
        hostname: st.hostname,
        conflicts: (plan.conflicts || []).map(({ type, name, content }) => ({ id: "", type, name, content })),
        locked: plan.locked || [],
      };
    }
    const d = retryData(st);
    if (!d) return null;
    const result = d.result || "records_failed";
    return {
      purpose: "retry",
      hostname: st.hostname,
      conflicts: [],
      locked: d.locked || [],
      result,
      error: d.error ? cleanCfMessage(d.error) : null,
      name: typeof d.name === "string" ? d.name : undefined,
      ...(WORKER_CODES.has(result) ? { help: workerHelp(d) } : {}),
    };
  } catch {
    return null;
  }
}

/** May this founder still use Connect with Cloudflare for this company
 *  (owner, active company of a subscriber, the button shown to them)? The
 *  routes check it again for a waiting question, as start does. */
export type CfAllowed = (companyId: string) => Promise<boolean>;

/** GET /api/domains/cloudflare/check?state=: while the founder removes
 *  names from their Worker, which of the watched names are still attached.
 *  Light and read only: the state is not used up, and with the waiting
 *  token we only read the DNS records at those names in the zone that was
 *  proven when the state was made. `expired`: the state or token is gone,
 *  or the founder isn't allowed anymore (Try again then starts a new
 *  sign-in). `watch: false`: nothing to watch (Try again by hand). */
export async function checkWorker(
  env: Env,
  userId: string,
  state: string,
  allowed: CfAllowed
): Promise<{ attached: string[]; free: string[]; watch: boolean; expired?: boolean; error?: string }> {
  const expired = { attached: [], free: [], watch: false, expired: true };
  const st = await peekState(env, state, "retry", userId);
  if (!st) return expired;
  const d = retryData(st);
  if (!d) return expired;
  const names = (d.watch || []).filter((n) => (d.locked || []).includes(n));
  if (!d.zoneId || !names.length) return { attached: [], free: [], watch: false };
  if (!(await allowed(st.company_id))) return expired;
  const token = st.token_enc ? await decryptToken(env, st.token_enc) : null;
  if (!token) return expired;
  // At most one look per state every 2 s (the page waits 3 s or more), so
  // a loop or a script can't spend the founder's Cloudflare rate limit.
  // Claimed atomically in the row: a second request in the window gets
  // "too soon" and reads nothing.
  const now = Date.now();
  const claim = await env.DB.prepare(
    `UPDATE domain_oauth_state SET data = json_set(data, '$.checkedAt', ?) WHERE id = ? AND purpose = 'retry' AND json_valid(data) AND COALESCE(json_extract(data, '$.checkedAt'), 0) <= ?`
  )
    .bind(now, await sha256(state), now - CHECK_EVERY_MS)
    .run();
  if (!claim.meta?.changes) return { attached: names, free: [], watch: true, error: "too_soon" };
  const attached: string[] = [];
  const free: string[] = [];
  for (const name of names) {
    const recs = await cfApi<DnsRecord[]>(token, "GET", `/zones/${encodeURIComponent(d.zoneId)}/dns_records?name=${encodeURIComponent(name)}&per_page=50`);
    if (!recs.ok && recs.status === 401) return expired;
    // Couldn't look this time: still attached as far as we know
    if (!recs.ok) return { attached: names, free: [], watch: true, error: cleanCfMessage(recs.message) };
    if (recs.result.some((r) => String(r.name).toLowerCase() === name && isAddress(r) && isLockedRecord(r))) attached.push(name);
    else free.push(name);
  }
  return { attached, free, watch: true };
}

/** A waiting state that may be answered: taken (single use), its token
 *  decrypted, and the founder still allowed. Otherwise the token is revoked. */
async function takeWaiting(env: Env, userId: string, state: string, purpose: "replace" | "retry", allowed: CfAllowed): Promise<{ st: StateRow; token: string } | null> {
  const st = await takeState(env, state, purpose, userId);
  if (!st) return null;
  const token = st.token_enc ? await decryptToken(env, st.token_enc) : null;
  if (!token) return null;
  if (!(await allowed(st.company_id))) {
    await revokeToken(env, token);
    return null;
  }
  return { st, token };
}

/** POST /api/domains/cloudflare/replace {state, replace}: the founder's
 *  answer: Replace, or Keep (then only the free names get our record).
 *  Single use: the state is gone afterwards (the token is revoked, or waits
 *  in a new retry state when Cloudflare refused). */
export async function confirmReplace(env: Env, userId: string, state: string, replace: boolean, allowed: CfAllowed): Promise<CfOutcome> {
  const w = await takeWaiting(env, userId, state, "replace", allowed);
  if (!w) return { result: "expired" };
  let plan: (Plan & { find?: boolean; looked?: boolean }) | null = null;
  try {
    plan = JSON.parse(w.st.data || "");
  } catch {}
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.names)) {
    await revokeToken(env, w.token);
    return { result: "failed" };
  }
  return proceed(env, { ...w.st, deadline: w.st.expires_at, find: plan.find === true, looked: plan.looked === true }, w.token, { plan, mode: replace ? "replace" : "keep" });
}

/** POST /api/domains/cloudflare/retry {state}: "Try again" after Cloudflare
 *  refused (or once a Worker let go of the names), with the waiting token
 *  (no new sign-in), within the 10 minutes of the first wait. Looks at the
 *  records afresh, so what the founder changed in Cloudflare counts.
 *  "expired": the token is gone or no longer works; the page then starts a
 *  new sign-in. */
export async function retryConnect(env: Env, userId: string, state: string, allowed: CfAllowed): Promise<CfOutcome> {
  const w = await takeWaiting(env, userId, state, "retry", allowed);
  if (!w) return { result: "expired" };
  const d = retryData(w.st) || {};
  return proceed(env, { ...w.st, deadline: w.st.expires_at, find: d.find === true, looked: d.looked === true }, w.token, { mode: "ask" });
}

/** The waiting "retry" state (this founder's) is used up and its token
 *  revoked: once "Find the Worker" has a working new sign-in, or when the
 *  domain is gone. */
async function dropWaiting(env: Env, userId: string, state: string): Promise<void> {
  const st = await takeState(env, state, "retry", userId);
  const token = st?.token_enc ? await decryptToken(env, st.token_enc) : null;
  if (token) await revokeToken(env, token);
}
