// "Connect with Cloudflare": when a founder's domain is on Cloudflare, one
// sign-in adds the records for them (OAuth, authorization code + PKCE, token
// sent with client_secret_post).
//
// 1. start: a single-use state row (user, company, app, hostname, PKCE
//    verifier; 10 minutes), then off to Cloudflare's consent screen
//    (scopes zone.read dns.write).
// 2. callback: the state must belong to the signed-in founder. Exchange the
//    code, find the zone in their account, look at the records at the
//    website address and the bare domain. Records of ours are kept; any
//    other A/AAAA/CNAME there is NOT replaced silently: the token goes into a
//    new 10-minute state row (AES-GCM encrypted) and the founder sees what's
//    there and decides (replace: a POST with that state).
// 3. Create CNAME www -> fallback.openpolsia.com and CNAME @ -> the same
//    (Cloudflare flattens it), DNS only, comment "OpenPolsia"; mark the
//    domain proven (the founder's account has the zone), create the custom
//    hostnames (www and the bare domain, which redirects to www).
// The token is never stored in plain text, logged or returned; it's
// discarded when the records are done (or the state row expires).
// OAuth access tokens are sent like API tokens (Authorization: Bearer) to
// https://api.cloudflare.com/client/v4, as Wrangler does with its OAuth tokens.

import type { Env } from "./types";
import { CNAME_TARGET } from "./domain-guide";
import { findZone } from "./domain-dns";
import { refreshDomain } from "./domains";
import { addBareDomain, appOf, bareOf, envOf, getAppDomain, markAliasVerified, getAlias, type DomainEnv, type DomainRow } from "./domain-setup";

const AUTHORIZE_URL = "https://dash.cloudflare.com/oauth2/auth";
const TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
const API = "https://api.cloudflare.com/client/v4";
const SCOPES = "zone.read dns.write";
const STATE_TTL_MS = 10 * 60_000;

/** Result codes in the redirect back to the dashboard (the panel has the words). */
export type CfResultCode =
  | "done"
  | "replace"
  | "denied"
  | "expired"
  | "zone_not_found"
  | "token_failed"
  | "records_failed"
  | "failed";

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
function backToDashboard(env: Env, companyId: string, app: string, domainEnv: DomainEnv, code: CfResultCode, state?: string): string {
  const q = new URLSearchParams({ domain_cf: code, app, env: domainEnv });
  if (state) q.set("state", state);
  return `${origin(env)}/dashboard/${encodeURIComponent(companyId)}?${q}`;
}

// --- State rows ---

interface StateRow {
  id: string;
  user_id: string;
  company_id: string;
  app_name: string;
  env: DomainEnv;
  hostname: string;
  purpose: "authorize" | "replace";
  verifier: string | null;
  token_enc: string | null;
  data: string | null;
  expires_at: string;
}

async function newState(
  env: Env,
  s: Omit<StateRow, "id" | "expires_at">
): Promise<string> {
  const state = randomB64(32);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO domain_oauth_state (id, user_id, company_id, app_name, env, hostname, purpose, verifier, token_enc, data, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(await sha256(state), s.user_id, s.company_id, s.app_name, s.env, s.hostname, s.purpose, s.verifier, s.token_enc, s.data, new Date(now + STATE_TTL_MS).toISOString(), new Date(now).toISOString())
    .run();
  return state;
}

/** Take a state row (single use: it's deleted). null when unknown, expired,
 *  of another purpose, or of another user. */
async function takeState(env: Env, state: string, purpose: StateRow["purpose"], userId: string): Promise<StateRow | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) return null;
  const row = await env.DB.prepare(`DELETE FROM domain_oauth_state WHERE id = ? AND purpose = ? RETURNING *`)
    .bind(await sha256(state), purpose)
    .first<StateRow>();
  if (!row || row.user_id !== userId || Date.parse(row.expires_at) < Date.now()) return null;
  return row;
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
}

/** A record at one of our names that is in the way (shown to the founder). */
export interface Conflict {
  id: string;
  type: string;
  name: string;
  content: string;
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
}

const isOurs = (r: DnsRecord) => r.type === "CNAME" && r.content.toLowerCase().replace(/\.$/, "") === CNAME_TARGET;

async function planRecords(token: string, row: DomainRow): Promise<{ ok: true; plan: Plan } | { ok: false; code: CfResultCode }> {
  const zone = row.zone || (await findZone(row.hostname)).zone;
  const zones = await cfApi<{ id: string; name: string }[]>(token, "GET", `/zones?name=${encodeURIComponent(zone)}&per_page=5`);
  if (!zones.ok) return { ok: false, code: zones.status === 401 || zones.status === 403 ? "zone_not_found" : "failed" };
  const z = zones.result.find((x) => x.name.toLowerCase() === zone);
  if (!z) return { ok: false, code: "zone_not_found" };
  const bare = bareOf({ hostname: row.hostname, zone, env: row.env });
  const names = bare ? [row.hostname, bare] : [row.hostname];
  const plan: Plan = { zoneId: z.id, zone, names, done: [], unproxy: [], conflicts: [] };
  for (const name of names) {
    const recs = await cfApi<DnsRecord[]>(token, "GET", `/zones/${encodeURIComponent(z.id)}/dns_records?name=${encodeURIComponent(name)}&per_page=50`);
    if (!recs.ok) return { ok: false, code: "failed" };
    const atName = recs.result.filter((r) => r.name.toLowerCase() === name);
    const ours = atName.find(isOurs);
    if (ours) {
      plan.done.push(name);
      if (ours.proxied) plan.unproxy.push(String(ours.id).slice(0, 64));
      // Our CNAME plus a leftover A/AAAA can't both exist; nothing else to do
      continue;
    }
    for (const r of atName) {
      if (r.type === "A" || r.type === "AAAA" || r.type === "CNAME") {
        plan.conflicts.push({ id: String(r.id).slice(0, 64), type: r.type, name: r.name.slice(0, 253), content: String(r.content).slice(0, 253) });
      }
    }
  }
  return { ok: true, plan };
}

async function applyPlan(env: Env, token: string, row: DomainRow, plan: Plan, replace: boolean): Promise<CfResultCode> {
  if (plan.conflicts.length && !replace) return "replace";
  for (const c of plan.conflicts) {
    const d = await cfApi(token, "DELETE", `/zones/${encodeURIComponent(plan.zoneId)}/dns_records/${encodeURIComponent(c.id)}`);
    if (!d.ok && d.status !== 404) return "records_failed";
  }
  for (const id of plan.unproxy || []) {
    const r = await cfApi(token, "PATCH", `/zones/${encodeURIComponent(plan.zoneId)}/dns_records/${encodeURIComponent(id)}`, { proxied: false });
    if (!r.ok) return "records_failed";
  }
  for (const name of plan.names) {
    if (plan.done.includes(name)) continue;
    const r = await cfApi(token, "POST", `/zones/${encodeURIComponent(plan.zoneId)}/dns_records`, {
      type: "CNAME",
      name,
      content: CNAME_TARGET,
      proxied: false,
      ttl: 1,
      comment: "OpenPolsia",
    });
    if (!r.ok) return "records_failed";
  }
  await finish(env, row, plan.zone);
  return "done";
}

/** Records are in place: the founder's account has the zone, so ownership
 *  is proven; create (or refresh) the custom hostnames. */
async function finish(env: Env, row: DomainRow, zone: string) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE custom_domain SET setup_method = 'cloudflare', zone = COALESCE(zone, ?), provider = 'cloudflare', verified_at = COALESCE(verified_at, ?), updated_at = ? WHERE hostname = ?`
  )
    .bind(zone, now, now, row.hostname)
    .run();
  const fresh = (await env.DB.prepare(`SELECT * FROM custom_domain WHERE hostname = ?`).bind(row.hostname).first<DomainRow>())!;
  const refreshed = ((await refreshDomain(env, fresh, true)) as DomainRow | null) || fresh;
  if (bareOf({ hostname: refreshed.hostname, zone, env: refreshed.env })) {
    const existing = await getAlias(env.DB, refreshed.hostname);
    if (existing && !existing.verified_at) await markAliasVerified(env.DB, existing.hostname);
    const r = await addBareDomain(env, { ...refreshed, zone }, { verified: true });
    if (!r.ok) console.log("bare domain after cloudflare connect failed", r.status);
  }
}

// --- Routes ---

/** GET /api/domains/cloudflare/start?company=&app= (the owner, checked by the caller). */
export async function startConnect(env: Env, userId: string, row: DomainRow): Promise<Response> {
  const verifier = randomB64(48);
  const challenge = await sha256(verifier);
  const state = await newState(env, {
    user_id: userId,
    company_id: row.company_id,
    app_name: appOf(row),
    env: envOf(row),
    hostname: row.hostname,
    purpose: "authorize",
    verifier,
    token_enc: null,
    data: null,
  });
  const q = new URLSearchParams({
    response_type: "code",
    client_id: env.CF_OAUTH_CLIENT_ID!,
    redirect_uri: redirectUri(env),
    scope: SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return Response.redirect(`${AUTHORIZE_URL}?${q}`, 302);
}

/** GET /api/domains/cloudflare/callback (signed in). Returns where to send the founder. */
export async function handleCallback(env: Env, url: URL, userId: string): Promise<string> {
  const st = await takeState(env, url.searchParams.get("state") || "", "authorize", userId);
  if (!st) return `${origin(env)}/dashboard?domain_cf=expired`;
  const back = (code: CfResultCode, state?: string) => backToDashboard(env, st.company_id, st.app_name, st.env, code, state);
  if (url.searchParams.get("error")) return back("denied");
  const code = url.searchParams.get("code") || "";
  if (!code || code.length > 2048) return back("failed");

  // The domain must still be this founder's, for the same app
  const row = await getAppDomain(env.DB, st.company_id, st.app_name, st.env);
  if (!row || row.hostname !== st.hostname) return back("expired");
  const owner = await env.DB.prepare(`SELECT id FROM "company" WHERE id = ? AND user_id = ?`).bind(st.company_id, userId).first();
  if (!owner) return back("expired");

  let token: string | null = null;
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
        code_verifier: st.verifier || "",
      }),
    });
    const data = (await res.json().catch(() => null)) as { access_token?: unknown } | null;
    if (res.ok && typeof data?.access_token === "string") token = data.access_token;
    else console.log("cloudflare oauth token exchange failed", res.status);
  } catch (e) {
    console.log("cloudflare oauth token exchange failed", String(e).slice(0, 80));
  }
  if (!token) return back("token_failed");

  const p = await planRecords(token, row);
  if (!p.ok) return back(p.code);
  if (p.plan.conflicts.length) {
    // Ask first. The token waits (encrypted) for at most 10 minutes.
    const state = await newState(env, {
      user_id: userId,
      company_id: st.company_id,
      app_name: st.app_name,
      env: st.env,
      hostname: row.hostname,
      purpose: "replace",
      verifier: null,
      token_enc: await encryptToken(env, token),
      data: JSON.stringify(p.plan),
    });
    return back("replace", state);
  }
  return back(await applyPlan(env, token, row, p.plan, false));
}

/** GET /api/domains/cloudflare/replace?state=: what's in the way (no token). */
export async function replaceInfo(env: Env, userId: string, state: string): Promise<{ hostname: string; conflicts: Conflict[] } | null> {
  const st = await peekState(env, state, "replace", userId);
  if (!st) return null;
  try {
    const plan = JSON.parse(st.data || "{}") as Plan;
    return { hostname: st.hostname, conflicts: (plan.conflicts || []).map(({ type, name, content }) => ({ id: "", type, name, content })) };
  } catch {
    return null;
  }
}

/** POST /api/domains/cloudflare/replace {state, replace}: the founder's
 *  answer. Single use: the state (and the token) are gone afterwards. */
export async function confirmReplace(env: Env, userId: string, state: string, replace: boolean): Promise<CfResultCode> {
  const st = await takeState(env, state, "replace", userId);
  if (!st) return "expired";
  if (!replace) return "denied";
  const row = await getAppDomain(env.DB, st.company_id, st.app_name, st.env);
  if (!row || row.hostname !== st.hostname) return "expired";
  const token = st.token_enc ? await decryptToken(env, st.token_enc) : null;
  if (!token) return "expired";
  let plan: Plan;
  try {
    plan = JSON.parse(st.data || "") as Plan;
  } catch {
    return "failed";
  }
  return applyPlan(env, token, row, plan, true);
}
