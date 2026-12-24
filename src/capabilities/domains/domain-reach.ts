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
//
// In a founder's own zone we ask the address itself (probe): GET
// https://<hostname>/.well-known/firmkit-reach/<random>, and only this
// platform can give the right answer: an HMAC over the random value, the
// hostname and its row (worker.ts answers it through reachAnswer, before
// any redirect). The random value is new each time, so an answer can't be
// kept or cached, and it says nothing about the ownership token. It proves
// where requests go, never who owns the name: a new hostname is connected
// without any proof (domains.ts needsOwnershipProof), and one held by a
// company that doesn't own it keeps its owner out. Only someone who controls
// the hostname's traffic could pass our answer on. Outcomes:
// - our answer: it reaches us;
// - a redirect to a live address of the same company: visitors arrive;
// - any other answer (2xx, 3xx, 404...): it doesn't reach us;
// - nothing usable (a timeout, 403, 429, 5xx): we can't tell. It doesn't
//   count as connected, and it is kept only while Cloudflare has the
//   hostname active (cfActive); else it is warned about and released like
//   any other, so a site that blocks us holds no name forever.
// One exception: a fetch from this worker to a hostname of our own
// Cloudflare for SaaS zone can't come back to it (Cloudflare answers 522, as
// in apps.ts). So with a 522 we go by Cloudflare: it makes a hostname whose
// DNS is at Cloudflare active only when its record leads to us, and "moved"
// when it doesn't anymore. Only 522: the other 52x come from a server that
// isn't ours (521 refused, 525 and 526 its certificate).

import type { Env } from "../../platform/types";
import { b64url, timingSafeEqual } from "../../platform/encode";
import { hostBlockReason, readCapped } from "../../platform/net-guard";
import { isActiveDomain } from "../hosting/app-address";
import { signForward } from "./edge-forward";
import { getCustomHostname, isPlatformHost, isServable, type CustomDomainRow } from "./domains";
import { edgeAccount, edgeCall, edgeRoutes, edgeZone, edgeZoneCall, otherWorkerOn, resyncCatchallZone, zoneOwner, type DnsRec, type ZoneOwner } from "./domain-catchall";
import { patchRecord, recordsNamed } from "./zone-records";
import { dnsReach } from "./domain-dns";
import { CNAME_TARGET, type Proxied } from "./domain-guide";
import { getDomain } from "tldts";

/** A connected address: custom_domain or domain_alias */
export type ReachRow = Pick<CustomDomainRow, "hostname" | "company_id" | "verified_at" | "cf_id" | "verification" | "created_at">;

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
  const list = await recordsNamed(edgeZoneCall<DnsRec[]>(owner.account, acct.token), zoneId, host, 100);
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
    const r = await patchRecord(edgeZoneCall(owner.account, acct.token), zoneId, rec.id, { proxied: false });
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

// ---------- Asking the address itself ----------

export const REACH_PATH = "/.well-known/firmkit-reach/";
const NONCE = /^[A-Za-z0-9_-]{22}$/;
const PROBE_MS = 5000;

function signReach(secret: string, nonce: string, row: Pick<ReachRow, "hostname" | "company_id" | "created_at">): Promise<string> {
  return signForward(secret, ["domain-reach", nonce, clean(row.hostname), row.company_id, row.created_at].join("\n"));
}

/** worker.ts: our answer on a connected (proven) hostname, whatever state
 *  it is in; null for any other request. */
export async function reachAnswer(request: Request, env: Env, hostname: string): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (request.method !== "GET" || !pathname.startsWith(REACH_PATH) || !env.BETTER_AUTH_SECRET || isPlatformHost(hostname, env)) return null;
  const nonce = pathname.slice(REACH_PATH.length);
  if (!NONCE.test(nonce)) return null;
  const row = await env.DB.prepare(
    `SELECT hostname, company_id, created_at FROM custom_domain WHERE hostname = ?1 AND verified_at IS NOT NULL
     UNION ALL SELECT hostname, company_id, created_at FROM domain_alias WHERE hostname = ?1 AND verified_at IS NOT NULL LIMIT 1`
  )
    .bind(hostname)
    .first<Pick<ReachRow, "hostname" | "company_id" | "created_at">>();
  if (!row) return null;
  return new Response(await signReach(env.BETTER_AUTH_SECRET, nonce, row), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
}

/** What the hostname's https address answers now. to: the live address of
 *  the same company it redirects to. */
async function probe(env: Env, row: ReachRow): Promise<{ at: "us" | "cloudflare says us" | "elsewhere" | "unclear"; to?: string }> {
  const host = clean(row.hostname);
  if (!env.BETTER_AUTH_SECRET || hostBlockReason(host) || isPlatformHost(host, env)) return { at: "unclear" };
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  let tooLarge = false;
  try {
    const res = await fetch(`https://${host}${REACH_PATH}${nonce}`, { redirect: "manual", headers: { accept: "text/plain" }, signal: AbortSignal.timeout(PROBE_MS) });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      const to = await liveAddressOf(env, row, res.headers.get("location"));
      return { at: "elsewhere", ...(to ? { to } : {}) };
    }
    if (res.status === 403 || res.status === 429 || res.status >= 500) {
      await res.body?.cancel();
      console.log("domain reach: status", res.status, cfActive(row) ? "active at Cloudflare" : "not active at Cloudflare");
      // Our own zone (above): Cloudflare's word for it
      return { at: res.status === 522 && cfActive(row) ? "cloudflare says us" : "unclear" };
    }
    const body = await readCapped(res, 1024, () => ((tooLarge = true), new Error("not our answer")));
    const ours = await signReach(env.BETTER_AUTH_SECRET, nonce, row);
    return { at: res.status === 200 && timingSafeEqual(new TextDecoder().decode(body), ours) ? "us" : "elsewhere" };
  } catch (e) {
    if (tooLarge) return { at: "elsewhere" };
    console.log("domain reach: no answer", String(e).slice(0, 80), cfActive(row) ? "active at Cloudflare" : "not active at Cloudflare");
    return { at: "unclear" };
  }
}

/** Cloudflare had the hostname active at our last read (its own status, not a held one). */
export function cfActive(row: Pick<ReachRow, "verification">): boolean {
  try {
    return JSON.parse(row.verification || "{}")?.cf_status === "active";
  } catch {
    return false;
  }
}

/** The hostname of a Location, when it is another, live address of the same company. */
async function liveAddressOf(env: Env, row: ReachRow, location: string | null): Promise<string | null> {
  let to: string;
  try {
    const u = new URL(location || "", `https://${clean(row.hostname)}/`);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    to = clean(u.hostname);
  } catch {
    return null;
  }
  if (to === clean(row.hostname)) return null;
  const live = await env.DB.prepare(`SELECT verified_at, cf_id, status, ssl_status, updated_at, hostname, app_name, env FROM custom_domain WHERE hostname = ? AND company_id = ?`)
    .bind(to, row.company_id)
    .first<CustomDomainRow>();
  return live && isActiveDomain(live) ? to : null;
}

// ---------- The answer for the callers ----------

/** A name that shows only Cloudflare's addresses: what is behind it
 *  (Proxied), and the live address of the same company it sends visitors to. */
export async function throughProxy(env: Env, row: ReachRow): Promise<{ proxied: Proxied; to?: string }> {
  if (!row.verified_at) return { proxied: null };
  const own = await ownRecord(env, row);
  if (own && own.toUs !== false) return { proxied: own.toUs ? "us" : "unknown" };
  const p = await probe(env, row);
  if (p.at === "us") return { proxied: "us" };
  // Its record in our own zone isn't a CNAME to us: no benefit of the doubt
  if (!own && p.at === "cloudflare says us") return { proxied: "us" };
  if (!own && p.at === "unclear") return { proxied: "unclear" };
  return { proxied: null, ...(p.to ? { to: p.to } : {}) };
}

/** A name that DNS shows elsewhere: the live address of the same company it
 *  redirects to (a registrar's forwarding, a rule), or null. */
export async function redirectsTo(env: Env, row: ReachRow): Promise<string | null> {
  return row.verified_at ? (await probe(env, row)).to || null : null;
}

/** The hostname reaches us now: public DNS shows our record, or it does
 *  through Cloudflare's proxy. "maybe": behind the proxy, and we can't tell. */
export async function reachesUsNow(env: Env, row: ReachRow): Promise<boolean | "maybe"> {
  const dns = await dnsReach(row.hostname);
  if (dns !== "proxy") return dns === "us";
  const { proxied } = await throughProxy(env, row);
  return proxied === "us" || (proxied ? "maybe" : false);
}
