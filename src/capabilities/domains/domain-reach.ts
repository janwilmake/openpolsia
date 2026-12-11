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
// until the hostname isn't served anyway. A hostname that a Worker of
// someone's own answers in that zone (a route, which needs the proxy) is
// left as it is: its visitors reach that Worker, not us.

import type { Env } from "../../platform/types";
import { getCustomHostname, isServable, type CustomDomainRow } from "./domains";
import { edgeAccount, edgeCall, edgeRoutes, edgeZone, otherWorkerOn, resyncCatchallZone, zoneOwner, type DnsRec, type ZoneOwner } from "./domain-catchall";
import { pointsToUs } from "./domain-dns";
import { CNAME_TARGET } from "./domain-guide";
import { getDomain } from "tldts";

/** A connected address: custom_domain or domain_alias */
export type ReachRow = Pick<CustomDomainRow, "hostname" | "company_id" | "verified_at" | "cf_id">;

const clean = (s: string) => s.toLowerCase().replace(/\.$/, "");

/** The hostname's record in our own zone of its domain. toUs: it is a CNAME
 *  to our target (null: we couldn't tell). Proxied: set to DNS only when
 *  that is safe. null: the zone isn't ours (anymore), isn't the one in use,
 *  or belongs to another account than the hostname's company. */
export async function ownRecord(env: Env, row: ReachRow): Promise<{ toUs: boolean | null } | null> {
  if (!row.verified_at) return null;
  const host = clean(row.hostname);
  const zone = getDomain(host, { allowPrivateDomains: true });
  if (!zone) return null;
  let owner: ZoneOwner | null;
  try {
    owner = await zoneOwner(env.DB, zone);
  } catch (e) {
    // D1 didn't answer: not the same as "not ours"
    return /no such table/i.test(String(e)) ? null : { toUs: null };
  }
  if (!owner) return null;
  if (owner.companyId !== row.company_id) {
    const same = await env.DB.prepare(`SELECT 1 FROM "company" a JOIN "company" b ON b.user_id = a.user_id WHERE a.id = ? AND b.id = ?`)
      .bind(owner.companyId, row.company_id)
      .first();
    if (!same) return null;
  }
  const acct = edgeAccount(env, owner.account);
  if (!acct) return { toUs: null };
  // A row without its zone's id (imported before the zone was made)
  let zoneId = owner.zoneId;
  if (!zoneId) {
    const found = await edgeZone(owner.account, acct, zone);
    if (!found.ok) return { toUs: null };
    if (!found.result) return null;
    zoneId = found.result.id;
  }
  const z = `/zones/${encodeURIComponent(zoneId)}`;
  const list = await edgeCall<DnsRec[]>(owner.account, acct.token, "GET", `${z}/dns_records?name=${encodeURIComponent(host)}&per_page=100`);
  if (!list.ok) {
    // The zone is gone from our account (its domain left): not ours anymore,
    // so it isn't held for that
    const found = await edgeZone(owner.account, acct, zone);
    return found.ok && found.result?.id !== zoneId ? null : { toUs: null };
  }
  const rec = (list.result || []).find((r) => r.type === "CNAME" && clean(r.name) === host && clean(r.content) === CNAME_TARGET);
  if (!rec) return { toUs: false };
  // A zone whose nameservers aren't in use (yet) says nothing about the traffic
  const zoneNow = await edgeCall<{ status?: string }>(owner.account, acct.token, "GET", z);
  if (!zoneNow.ok) return { toUs: null };
  if (zoneNow.result.status !== "active") return null;
  if (!rec.proxied) return { toUs: true };
  const routes = await edgeRoutes(owner.account, acct.token, zoneId);
  if (!routes.ok || otherWorkerOn(routes.result || [], host)) return { toUs: null };
  if (await mayTurnOff(env, row)) {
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
