// Does a connected hostname reach us when public DNS can't tell? Behind
// Cloudflare's proxy (orange cloud) a name shows only Cloudflare's own
// addresses, whatever its record says. So "DNS doesn't show our record" is
// no proof that it isn't there.
//
// In a zone of one of our own accounts (bought or moved here, a grant, Use
// Firmkit DNS) we read the record itself: a CNAME to our target reaches
// us. A proxied one, e.g. copied along from the domain's old zone, is set
// to DNS only here: the founder has no access to that zone, so they are
// never asked to. Only the record of the hostname itself: the catch-all's
// "*" (domain-catchall.ts) is proxied on purpose and stays.
//
// Turning the proxy off never interrupts visitors: through the proxy they
// get the zone's certificate, without it the custom hostname's. So it
// waits until Cloudflare has the hostname and its certificate active, or
// until the hostname isn't served anyway.

import type { Env } from "../../platform/types";
import { getCustomHostname, isServable, type CustomDomainRow } from "./domains";
import { edgeAccount, edgeCall, resyncCatchallZone, zoneOwner, type DnsRec } from "./domain-catchall";
import { pointsToUs } from "./domain-dns";
import { CNAME_TARGET } from "./domain-guide";
import { getDomain } from "tldts";

/** A connected address: custom_domain or domain_alias */
export type ReachRow = Pick<CustomDomainRow, "hostname" | "company_id" | "verified_at" | "cf_id">;

const clean = (s: string) => s.toLowerCase().replace(/\.$/, "");

/** The hostname's record in our own zone of its domain. toUs: it is a CNAME
 *  to our target (null: Cloudflare didn't say). Proxied: set to DNS only
 *  when that is safe. null: the zone isn't ours, isn't the one in use, or
 *  belongs to another account than the hostname's company. */
export async function ownRecord(env: Env, row: ReachRow): Promise<{ toUs: boolean | null } | null> {
  if (!row.verified_at) return null;
  const host = clean(row.hostname);
  const zone = getDomain(host, { allowPrivateDomains: true });
  const owner = zone ? await zoneOwner(env.DB, zone).catch(() => null) : null;
  if (!zone || !owner?.zoneId) return null;
  if (owner.companyId !== row.company_id) {
    const same = await env.DB.prepare(`SELECT 1 FROM "company" a JOIN "company" b ON b.user_id = a.user_id WHERE a.id = ? AND b.id = ?`)
      .bind(owner.companyId, row.company_id)
      .first();
    if (!same) return null;
  }
  const acct = edgeAccount(env, owner.account);
  if (!acct) return { toUs: null };
  const z = `/zones/${encodeURIComponent(owner.zoneId)}`;
  const list = await edgeCall<DnsRec[]>(owner.account, acct.token, "GET", `${z}/dns_records?name=${encodeURIComponent(host)}&per_page=100`);
  if (!list.ok) return { toUs: null };
  const rec = (list.result || []).find((r) => r.type === "CNAME" && clean(r.name) === host && clean(r.content) === CNAME_TARGET);
  if (!rec) return { toUs: false };
  // A zone whose nameservers aren't in use (yet) says nothing about the traffic
  const zoneNow = await edgeCall<{ status?: string }>(owner.account, acct.token, "GET", z);
  if (!zoneNow.ok) return { toUs: null };
  if (zoneNow.result.status !== "active") return null;
  if (rec.proxied && (await mayTurnOff(env, row))) {
    const r = await edgeCall(owner.account, acct.token, "PATCH", `${z}/dns_records/${encodeURIComponent(rec.id)}`, { proxied: false });
    console.log(r.ok ? "own zone: a connected hostname's proxy turned off" : "own zone: proxy not turned off");
    // The catch-all keeps a route for each proxied name
    if (r.ok) await resyncCatchallZone(env, zone);
  }
  return { toUs: true };
}

/** The proxy may go: Cloudflare serves the hostname with its certificate,
 *  or we don't serve it at all now (e.g. "moved"). */
async function mayTurnOff(env: Env, row: ReachRow): Promise<boolean> {
  if (!row.cf_id) return true;
  const h = await getCustomHostname(env, row.cf_id);
  if (!h.ok) return false;
  if (h.result.status === "active" && h.result.ssl?.status === "active") return true;
  return !!h.result.status && !isServable({ ...row, status: h.result.status });
}

/** A name that shows only Cloudflare's addresses: us (it reaches us),
 *  unknown (we couldn't look), or null (not found to reach us). */
export type ThroughProxy = "us" | "unknown" | null;
export async function throughProxy(env: Env, row: ReachRow): Promise<ThroughProxy> {
  const own = await ownRecord(env, row);
  if (!own || own.toUs === false) return null;
  return own.toUs ? "us" : "unknown";
}

/** The hostname reaches us now: public DNS shows our record, or it does
 *  through Cloudflare's proxy. */
export async function reachesUsNow(env: Env, row: ReachRow): Promise<boolean> {
  return (await pointsToUs(row.hostname)) || (await throughProxy(env, row)) === "us";
}
