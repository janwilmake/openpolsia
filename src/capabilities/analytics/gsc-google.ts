// Google's side of Search Console for founders' domains (gsc.ts): a service
// account's sign-in from the Worker and the few API calls we make.
//
// Sign-in: a JWT signed with the account's private key (RS256, WebCrypto,
// the key imported as pkcs8) exchanged at Google's token endpoint for an
// access token (scopes: webmasters and siteverification). Tokens are kept
// per account and scope set in this isolate until a few minutes before
// they end; the daily pulls get a read-only token (webmasters.readonly).
//
// Keys come from GSC_SERVICE_ACCOUNTS (a secret: a JSON array of the key
// files Google gives, one per service account; more get appended over
// time). A key, a JWT or an access token is never logged, returned or put
// in an error: errors say the call and Google's status only.

export const GSC_SCOPES = ["https://www.googleapis.com/auth/webmasters", "https://www.googleapis.com/auth/siteverification"];
/** The daily pulls only read: a token that can't change anything */
export const GSC_READ_SCOPES = ["https://www.googleapis.com/auth/webmasters.readonly"];
const TOKEN_URI = "https://oauth2.googleapis.com/token";
const SV_API = "https://www.googleapis.com/siteVerification/v1";
const SC_API = "https://www.googleapis.com/webmasters/v3";
/** A token is used until this long before it ends */
const TOKEN_MARGIN_MS = 5 * 60_000;

export interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

/** The pool's accounts from the secret, or [] (not set, or not a JSON
 *  array of keys). Only accounts with a client_email and a private key. */
export function serviceAccounts(raw: string | undefined): ServiceAccount[] {
  if (!raw) return [];
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    console.log("gsc: GSC_SERVICE_ACCOUNTS isn't JSON");
    return [];
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: ServiceAccount[] = [];
  for (const k of list) {
    const email = typeof k?.client_email === "string" ? k.client_email.trim().toLowerCase() : "";
    const key = typeof k?.private_key === "string" ? k.private_key : "";
    if (!email || !key.includes("PRIVATE KEY") || seen.has(email)) continue;
    seen.add(email);
    out.push({ client_email: email, private_key: key, ...(typeof k.token_uri === "string" && /^https:\/\/[a-z0-9.-]+\.googleapis\.com\//.test(k.token_uri) ? { token_uri: k.token_uri } : {}) });
  }
  return out;
}

const b64url = (bytes: Uint8Array) => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const textB64url = (s: string) => b64url(new TextEncoder().encode(s));

/** The DER bytes of a PEM private key (PKCS #8, as Google's key files have it). */
function pemBytes(pem: string): Uint8Array<ArrayBuffer> {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\\n/g, "").replace(/\s+/g, "");
  let bin = "";
  try {
    bin = atob(body);
  } catch {
    bin = "";
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The signed JWT Google's token endpoint takes for a service account. */
export async function signedJwt(acct: ServiceAccount, now = Date.now(), scopes = GSC_SCOPES): Promise<string> {
  const iat = Math.floor(now / 1000);
  const head = textB64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = textB64url(JSON.stringify({ iss: acct.client_email, scope: scopes.join(" "), aud: acct.token_uri || TOKEN_URI, iat, exp: iat + 3600 }));
  const key = await crypto.subtle.importKey("pkcs8", pemBytes(acct.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${claims}`)));
  return `${head}.${claims}.${b64url(sig)}`;
}

const tokens = new Map<string, { token: string; until: number }>();
/** Keys that imported (true) or not (false), per account and key */
const keyOk = new Map<string, boolean>();
/** Forget the kept tokens and key checks (tests) */
export function forgetGoogleTokens() {
  tokens.clear();
  keyOk.clear();
}

/** The pool's accounts whose private key imports (RSA, pkcs8); a key that
 *  doesn't is left out (never counted for room) and named in `bad`. */
export async function usableAccounts(raw: string | undefined): Promise<{ accounts: ServiceAccount[]; bad: string[] }> {
  const accounts: ServiceAccount[] = [];
  const bad: string[] = [];
  for (const a of serviceAccounts(raw)) {
    const id = `${a.client_email} ${a.private_key.length} ${a.private_key.slice(-40)}`;
    let ok = keyOk.get(id);
    if (ok === undefined) {
      ok = await crypto.subtle
        .importKey("pkcs8", pemBytes(a.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"])
        .then(() => true)
        .catch(() => false);
      keyOk.set(id, ok);
      if (!ok) console.log("gsc: a key in GSC_SERVICE_ACCOUNTS doesn't import", a.client_email);
    }
    if (ok) accounts.push(a);
    else bad.push(a.client_email);
  }
  return { accounts, bad };
}

/** An access token for the account: the kept one, else a new one. null:
 *  Google refused or couldn't be reached (said in the log, without the key). */
export async function accessToken(acct: ServiceAccount, now = Date.now(), scopes = GSC_SCOPES): Promise<string | null> {
  const id = `${acct.client_email} ${scopes.join(" ")}`;
  const kept = tokens.get(id);
  if (kept && kept.until - TOKEN_MARGIN_MS > now) return kept.token;
  try {
    const assertion = await signedJwt(acct, now, scopes);
    const res = await fetch(acct.token_uri || TOKEN_URI, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString()
    });
    const j = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
    if (!res.ok || !j?.access_token) {
      console.log("gsc: token refused", res.status);
      return null;
    }
    tokens.set(id, { token: j.access_token, until: now + Math.max(60, Number(j.expires_in) || 3600) * 1000 });
    return j.access_token;
  } catch (e) {
    // (The message never has the key: importKey and fetch don't echo it)
    console.log("gsc: token failed", String((e as Error)?.name || "error"));
    return null;
  }
}

/** transient: no answer, Google's own error, or a rate or quota limit
 *  (429, or a 403 for a limit): worth trying again, never a verdict. */
export type GoogleResult<T> = { ok: true; status: number; body: T } | { ok: false; status: number; error: string; transient: boolean };

const LIMIT_RE = /rate.?limit|quota|RESOURCE_EXHAUSTED/i;

/** One API call as the account. */
async function call<T>(acct: ServiceAccount, method: string, url: string, body?: unknown, scopes = GSC_SCOPES): Promise<GoogleResult<T>> {
  const token = await accessToken(acct, Date.now(), scopes);
  if (!token) return { ok: false, status: 0, error: "Google didn't sign the service account in.", transient: true };
  try {
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    let j: any = null;
    try {
      j = text ? JSON.parse(text) : {};
    } catch {
      j = {};
    }
    if (res.ok) return { ok: true, status: res.status, body: j as T };
    const what = url.replace(/^https:\/\/www\.googleapis\.com/, "").split("?")[0].replace(/sc-domain%3A[^/]+/g, ":site").replace(/sites\/[^/]+/g, "sites/:site");
    console.log("gsc: google error", method, what, res.status);
    const reasons = [j?.error?.status, ...(Array.isArray(j?.error?.errors) ? j.error.errors.map((e: any) => e?.reason) : []), ...(Array.isArray(j?.error?.details) ? j.error.details.map((d: any) => d?.reason) : [])].map((x) => String(x ?? "")).join(" ");
    const transient = res.status >= 500 || res.status === 429 || (res.status === 403 && LIMIT_RE.test(reasons));
    return { ok: false, status: res.status, error: String(j?.error?.message || `Google answered ${res.status}`).slice(0, 200), transient };
  } catch {
    return { ok: false, status: 0, error: "Couldn't reach Google.", transient: true };
  }
}

const site = (domain: string) => ({ type: "INET_DOMAIN", identifier: domain });
/** The Search Console property of a whole domain */
export const propertyOf = (domain: string) => `sc-domain:${domain}`;
const prop = (domain: string) => encodeURIComponent(propertyOf(domain));

/** The DNS TXT value that proves the domain (webResource.getToken). */
export async function verificationToken(acct: ServiceAccount, domain: string): Promise<GoogleResult<{ token?: string }>> {
  return call(acct, "POST", `${SV_API}/token`, { site: site(domain), verificationMethod: "DNS_TXT" });
}
/** Google checks the TXT record now (webResource.insert): ok once it's there. */
export async function verifyDomain(acct: ServiceAccount, domain: string): Promise<GoogleResult<{ id?: string }>> {
  return call(acct, "POST", `${SV_API}/webResource?verificationMethod=DNS_TXT`, { site: site(domain) });
}
/** No longer a verified owner of it (webResource.delete) */
export async function unverifyDomain(acct: ServiceAccount, domain: string): Promise<GoogleResult<unknown>> {
  return call(acct, "DELETE", `${SV_API}/webResource/${encodeURIComponent(`dns://${domain}`)}`);
}
/** In the account's Search Console (sites.add) */
export async function addSite(acct: ServiceAccount, domain: string): Promise<GoogleResult<unknown>> {
  return call(acct, "PUT", `${SC_API}/sites/${prop(domain)}`);
}
/** Out of the account's Search Console (sites.delete) */
export async function deleteSite(acct: ServiceAccount, domain: string): Promise<GoogleResult<unknown>> {
  return call(acct, "DELETE", `${SC_API}/sites/${prop(domain)}`);
}
/** The sitemap told to Google (sitemaps.submit) */
export async function submitSitemap(acct: ServiceAccount, domain: string, sitemapUrl: string): Promise<GoogleResult<unknown>> {
  return call(acct, "PUT", `${SC_API}/sites/${prop(domain)}/sitemaps/${encodeURIComponent(sitemapUrl)}`);
}

export interface SearchRow {
  keys?: string[];
  clicks?: number;
  impressions?: number;
  ctr?: number;
  position?: number;
}
/** searchanalytics.query for one dimension */
export async function searchRows(acct: ServiceAccount, domain: string, o: { from: string; to: string; dimension: "date" | "query" | "page"; rowLimit: number }): Promise<GoogleResult<{ rows?: SearchRow[] }>> {
  return call(acct, "POST", `${SC_API}/sites/${prop(domain)}/searchAnalytics/query`, { startDate: o.from, endDate: o.to, dimensions: [o.dimension], rowLimit: o.rowLimit }, GSC_READ_SCOPES);
}
