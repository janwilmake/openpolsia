// An address in a zone that is the company's here (a domain bought or moved
// here, an admin's grant, Use Firmkit DNS): we make its record ourselves, so
// setupDomain leaves no step for anyone. The founder has no other place to
// add it: the zone is in our account.
//
// Only a missing record is made: a CNAME to our target, DNS only (Cloudflare
// for SaaS serves the hostname). Another A, AAAA, CNAME or NS record at the
// name stays as it is and is named in the answer, with the call that changes
// it (the domains tool, the founder's). A "*" record in the zone doesn't
// count: an exact name goes before it. Only when the zone is in use (active:
// its nameservers are ours), and only for the company that owns the zone.

import { getDomain } from "tldts";
import type { Env } from "../../platform/types";
import { edgeAccount, edgeCall, zoneOwner, type DnsRec } from "./domain-catchall";
import { CNAME_TARGET } from "./domain-guide";

const clean = (s: unknown) => String(s ?? "").trim().toLowerCase().replace(/\.$/, "");

/** The record of a hostname in our zone of its domain.
 *  made: just now; there: it was already; missing: none (write was off);
 *  taken: another record is at the name (`at`); moving: none of its own, but
 *  a "*" record sends it to a site elsewhere that is still up (setupDomain
 *  leaves that switch to the founder); failed: Cloudflare didn't answer or
 *  refused. */
export interface OwnDns {
  hostname: string;
  zone: string;
  state: "made" | "there" | "missing" | "taken" | "moving" | "failed";
  at?: string[];
}

/** null: the zone isn't this company's here, or isn't in use (yet). */
export async function ownDns(env: Env, companyId: string, hostname: string, write: boolean): Promise<OwnDns | null> {
  const host = clean(hostname);
  const zone = getDomain(host, { allowPrivateDomains: true });
  if (!zone) return null;
  const owner = await zoneOwner(env.DB, zone).catch(() => null);
  if (!owner || owner.companyId !== companyId || !owner.zoneId) return null;
  const acct = edgeAccount(env, owner.account);
  if (!acct) return null;
  const z = `/zones/${encodeURIComponent(owner.zoneId)}`;
  const now = await edgeCall<{ status?: string }>(owner.account, acct.token, "GET", z);
  if (!now.ok) return { hostname: host, zone, state: "failed" };
  if (now.result.status !== "active") return null;
  const list = await edgeCall<DnsRec[]>(owner.account, acct.token, "GET", `${z}/dns_records?name=${encodeURIComponent(host)}&per_page=100`);
  if (!list.ok) return { hostname: host, zone, state: "failed" };
  // NS at the domain itself is the zone's own; below it, the name is run elsewhere
  const here = (list.result || []).filter((r) => clean(r.name) === host && (["A", "AAAA", "CNAME"].includes(r.type) || (r.type === "NS" && host !== zone)));
  if (here.some((r) => r.type === "CNAME" && clean(r.content) === CNAME_TARGET)) return { hostname: host, zone, state: "there" };
  if (here.length) return { hostname: host, zone, state: "taken", at: here.slice(0, 5).map((r) => `${r.type} ${clean(r.content).slice(0, 100)}`) };
  if (!write) return { hostname: host, zone, state: "missing" };
  const made = await edgeCall<DnsRec>(owner.account, acct.token, "POST", `${z}/dns_records`, { type: "CNAME", name: host, content: CNAME_TARGET, proxied: false, ttl: 1, comment: "OpenPolsia" });
  if (!made.ok) console.log("own zone: record not made", made.status);
  return { hostname: host, zone, state: made.ok ? "made" : "failed" };
}

/** What is left to do for an address in our own zone, for the AI. */
export function ownDnsText(d: OwnDns, env: "production" | "preview" = "production"): string {
  if (d.state === "made" || d.state === "there") return `The record of ${d.hostname} is in place: ${d.zone}'s DNS is here. Its certificate is being made, usually within minutes. Nothing to do.`;
  const add = `domains {action: "addRecord", domain: "${d.zone}", type: "CNAME", name: "${d.hostname}", content: "${CNAME_TARGET}"}`;
  if (d.state === "taken") {
    return `${d.hostname} has another DNS record: ${(d.at || []).join(", ")}. ${d.zone}'s DNS is here, so no provider is needed: with the founder's yes, delete that record (domains {action: "dns", domain: "${d.zone}"} gives its id, then deleteRecord) and run ${add}.`;
  }
  if (d.state === "moving") return `${d.hostname} still shows a site elsewhere (a "*" record in ${d.zone}'s DNS, which is here). With the founder's yes, this switches it: ${add}.`;
  if (d.state === "failed") return `We couldn't read or make the record of ${d.hostname} in ${d.zone}'s DNS here. Run the same setupDomain again in a minute, or ${add}.`;
  return `${d.hostname} needs a record in ${d.zone}'s DNS, which is here: setupDomain {domain: "${d.hostname}"${env === "preview" ? ', env: "preview"' : ""}} makes it, or ${add}.`;
}

/** Its status in a few words (the domain page's talk of steps at a provider doesn't fit). */
export function ownDnsStatus(d: OwnDns): string {
  return d.state === "made" || d.state === "there" ? "record in place, not live yet" : d.state === "taken" ? "another record is at this name" : "waiting for its record";
}
