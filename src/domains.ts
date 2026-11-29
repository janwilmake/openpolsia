// Custom domains: a company's website on the founder's own hostname (e.g.
// www.mybusiness.com) through Cloudflare for SaaS. The founder adds a CNAME
// to fallback.openpolsia.com; Cloudflare validates the hostname, issues the
// certificate (HTTP DCV, served by Cloudflare's edge) and sends the traffic
// to this worker through the "*/*" route on the openpolsia.com zone.
// API: https://developers.cloudflare.com/api/resources/custom_hostnames/

import type { Env } from "./types";

/** Customers point their CNAME here (a proxied AAAA 100:: on the zone). */
export const CNAME_TARGET = "fallback.openpolsia.com";

export const MAX_HOSTNAME_LENGTH = 253;

export interface CustomDomainRow {
  hostname: string;
  company_id: string;
  cf_id: string | null;
  status: string | null;
  ssl_status: string | null;
  verification: string | null;
  created_at: string;
  updated_at: string;
}

/** What Cloudflare returns for a custom hostname (the fields we use). */
interface CfCustomHostname {
  id: string;
  hostname: string;
  status?: string;
  verification_errors?: string[];
  ownership_verification?: { type?: string; name?: string; value?: string };
  ownership_verification_http?: { http_url?: string; http_body?: string };
  ssl?: {
    status?: string;
    method?: string;
    validation_records?: {
      txt_name?: string;
      txt_value?: string;
      http_url?: string;
      http_body?: string;
      cname?: string;
      cname_target?: string;
      status?: string;
    }[];
    validation_errors?: { message?: string }[];
  };
}

/** Hostname statuses where the website is served on the custom hostname.
 *  Cloudflare serves the HTTP certificate token from its edge itself, so
 *  pending hostnames don't need the worker for validation; serving them
 *  anyway means the site works as soon as Cloudflare routes the traffic. */
const SERVE_STATUSES = new Set(["active", "pending", "active_redeploying", "provisioned", "pending_provisioned"]);

export function isServable(status: string | null): boolean {
  return !!status && SERVE_STATUSES.has(status);
}

/** Hosts that belong to the platform itself (never a company's own domain). */
export function isPlatformHost(hostname: string, env: Env): boolean {
  const h = hostname.toLowerCase();
  if (h === "openpolsia.com" || h.endsWith(".openpolsia.com")) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h === "127.0.0.1" || h === "[::1]") return true;
  if (h.endsWith(".workers.dev")) return true;
  try {
    if (env.BETTER_AUTH_URL && new URL(env.BETTER_AUTH_URL).hostname.toLowerCase() === h) return true;
  } catch {}
  return false;
}

/** Normalize what a founder typed ("https://www.MyBusiness.com/") into a
 *  hostname and check that it looks like a real domain. Returns the
 *  hostname, or an error message. */
export function normalizeHostname(input: unknown): { hostname: string } | { error: string } {
  if (typeof input !== "string") return { error: "Enter a domain, for example www.mybusiness.com." };
  let h = input.trim().toLowerCase();
  h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//, ""); // scheme
  h = h.split(/[/?#]/)[0]; // path, query, fragment
  h = h.replace(/\.$/, ""); // trailing dot
  if (!h) return { error: "Enter a domain, for example www.mybusiness.com." };
  if (h.length > MAX_HOSTNAME_LENGTH) return { error: "That domain is too long." };
  if (/[@:\s*]/.test(h)) return { error: "Enter just the domain, for example www.mybusiness.com." };
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes("[")) return { error: "IP addresses can't be used, enter a domain name." };
  const labels = h.split(".");
  if (labels.length < 2) return { error: "Enter a full domain, for example www.mybusiness.com." };
  for (const l of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) {
      return { error: "That doesn't look like a valid domain. Use letters, numbers, dots and hyphens." };
    }
  }
  const tld = labels[labels.length - 1];
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld)) return { error: "That doesn't look like a valid domain." };
  if (h === "openpolsia.com" || h.endsWith(".openpolsia.com")) {
    return { error: "Your website already runs on openpolsia.com. Enter a domain you own." };
  }
  if (["localhost", "local", "internal", "test", "example", "invalid", "onion"].includes(tld) || h.endsWith(".workers.dev")) {
    return { error: "Enter a public domain you own." };
  }
  return { hostname: h };
}

// --- Cloudflare API ---

function cfConfigured(env: Env): boolean {
  return !!env.CF_SAAS_TOKEN && !!env.CF_ZONE_ID;
}

async function cf<T>(env: Env, method: string, path: string, body?: unknown): Promise<{ ok: true; result: T } | { ok: false; error: string; code?: number }> {
  if (!cfConfigured(env)) return { ok: false, error: "Custom domains are not configured on this server." };
  const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}/custom_hostnames${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.CF_SAAS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as { success?: boolean; result?: T; errors?: { code?: number; message?: string }[] } | null;
  if (!res.ok || !data?.success) {
    const err = data?.errors?.[0];
    console.log("cloudflare custom hostname error", method, res.status, err?.code);
    return { ok: false, error: err?.message || `Cloudflare returned ${res.status}`, code: err?.code };
  }
  return { ok: true, result: data.result as T };
}

/** POST /zones/{zone}/custom_hostnames (HTTP DCV, DV certificate, TLS 1.2+). */
export function createCustomHostname(env: Env, hostname: string) {
  return cf<CfCustomHostname>(env, "POST", "", {
    hostname,
    ssl: { method: "http", type: "dv", settings: { min_tls_version: "1.2" } },
  });
}

/** GET /zones/{zone}/custom_hostnames/{id} */
export function getCustomHostname(env: Env, id: string) {
  return cf<CfCustomHostname>(env, "GET", "/" + encodeURIComponent(id));
}

/** DELETE /zones/{zone}/custom_hostnames/{id} */
export function deleteCustomHostname(env: Env, id: string) {
  return cf<{ id: string }>(env, "DELETE", "/" + encodeURIComponent(id));
}

/** The validation details worth keeping (and showing) from a Cloudflare result. */
function verificationOf(h: CfCustomHostname) {
  return {
    ownership_verification: h.ownership_verification || null,
    ownership_verification_http: h.ownership_verification_http || null,
    ssl_method: h.ssl?.method || null,
    validation_records: h.ssl?.validation_records || [],
    errors: [
      ...(h.verification_errors || []),
      ...(h.ssl?.validation_errors || []).map((e) => e.message || "").filter(Boolean),
    ],
  };
}

// --- D1 + owner-facing view ---

export async function getCompanyDomain(env: Env, companyId: string): Promise<CustomDomainRow | null> {
  return env.DB.prepare(`SELECT * FROM custom_domain WHERE company_id = ? LIMIT 1`).bind(companyId).first<CustomDomainRow>();
}

export async function getDomainByHostname(env: Env, hostname: string): Promise<CustomDomainRow | null> {
  return env.DB.prepare(`SELECT * FROM custom_domain WHERE hostname = ?`).bind(hostname.toLowerCase()).first<CustomDomainRow>();
}

async function saveFromCloudflare(env: Env, hostname: string, companyId: string, h: CfCustomHostname, createdAt?: string) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO custom_domain (hostname, company_id, cf_id, status, ssl_status, verification, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(hostname) DO UPDATE SET cf_id = excluded.cf_id, status = excluded.status,
       ssl_status = excluded.ssl_status, verification = excluded.verification, updated_at = excluded.updated_at`
  )
    .bind(hostname, companyId, h.id, h.status || null, h.ssl?.status || null, JSON.stringify(verificationOf(h)), createdAt || now, now)
    .run();
}

/** The domain as the dashboard shows it. */
export function domainView(row: CustomDomainRow | null) {
  if (!row) return null;
  let v: { errors?: string[]; validation_records?: unknown[] } = {};
  try {
    v = row.verification ? JSON.parse(row.verification) : {};
  } catch {}
  return {
    hostname: row.hostname,
    status: row.status || "pending",
    sslStatus: row.ssl_status || "initializing",
    active: row.status === "active" && row.ssl_status === "active",
    cname: { name: row.hostname, target: CNAME_TARGET },
    apex: row.hostname.split(".").length === 2,
    errors: (v.errors || []).slice(0, 3),
    updatedAt: row.updated_at,
  };
}

/** Re-read the status from Cloudflare and store it. Returns the fresh row
 *  (or the stored one if Cloudflare can't be reached). */
export async function refreshDomain(env: Env, row: CustomDomainRow): Promise<CustomDomainRow> {
  if (!row.cf_id) return row;
  const r = await getCustomHostname(env, row.cf_id);
  if (!r.ok) return row;
  await saveFromCloudflare(env, row.hostname, row.company_id, r.result, row.created_at);
  return (await getDomainByHostname(env, row.hostname)) || row;
}

/** Remove the company's domain from Cloudflare and D1. */
export async function removeCompanyDomain(env: Env, companyId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const row = await getCompanyDomain(env, companyId);
  if (!row) return { ok: true };
  if (row.cf_id) {
    const r = await deleteCustomHostname(env, row.cf_id);
    // A "not found" error means it is already gone at Cloudflare
    if (!r.ok && !/not found|does not exist/i.test(r.error)) return { ok: false, error: r.error };
  }
  await env.DB.prepare(`DELETE FROM custom_domain WHERE company_id = ?`).bind(companyId).run();
  return { ok: true };
}

/** Connect a hostname to the company (replacing any domain it had). */
export async function connectDomain(
  env: Env,
  companyId: string,
  input: unknown
): Promise<{ ok: true; row: CustomDomainRow } | { ok: false; error: string; status: number }> {
  const n = normalizeHostname(input);
  if ("error" in n) return { ok: false, error: n.error, status: 400 };
  const hostname = n.hostname;
  if (!cfConfigured(env)) return { ok: false, error: "Custom domains are not configured on this server.", status: 503 };

  const taken = await getDomainByHostname(env, hostname);
  if (taken && taken.company_id !== companyId) {
    return { ok: false, error: "That domain is already connected to another company.", status: 409 };
  }
  if (taken) return { ok: true, row: await refreshDomain(env, taken) };

  // One domain per company: replacing deletes the old one first
  const removed = await removeCompanyDomain(env, companyId);
  if (!removed.ok) return { ok: false, error: "Couldn't remove your old domain: " + removed.error, status: 502 };

  const r = await createCustomHostname(env, hostname);
  if (!r.ok) {
    const msg = /duplicate|already exists/i.test(r.error)
      ? "That domain is already in use on OpenPolsia."
      : "Cloudflare couldn't add that domain: " + r.error;
    return { ok: false, error: msg, status: 502 };
  }
  // The POST response may not include the validation records yet
  // (Cloudflare recommends a later GET): "Check again" refreshes them.
  await saveFromCloudflare(env, hostname, companyId, r.result);
  return { ok: true, row: (await getDomainByHostname(env, hostname))! };
}
