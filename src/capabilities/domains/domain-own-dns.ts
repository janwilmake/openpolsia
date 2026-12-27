// An address in a zone that is the company's here (a domain bought or moved
// here, an admin's grant, Use Firmkit DNS): nobody has to go to a provider,
// the zone is in our account.
//
// A preview's address (setupDomain env "preview", the domain page, the
// preview tick: connectAppDomain): we make its record. Only
// a missing one: a CNAME to our target, DNS only (Cloudflare for SaaS serves
// the hostname). Any other record at the name stays as it is, also MX or TXT
// (a CNAME next to them would take their answers).
//
// A live version's address: never made by us, as adding or changing it can
// take a working site down for minutes (a "*" record may serve it now). One
// exception: the domain itself (or the bare domain that redirects to www)
// with no record at all. No "*" covers it, so nothing is served there and
// making its record takes nothing down. Its steps stay the usual ones
// (domain-guide.ts, domain-move.ts) with liveHereText on top: the records go
// in with the domains tool.
//
// Read only for the company that owns the zone, while the zone is in use
// (active: its nameservers are ours) and still in the account.

import { getDomain } from "tldts";
import type { Env } from "../../platform/types";
import { edgeAccount, edgeCall, edgeZone, zoneOwner, type DnsRec } from "./domain-catchall";
import { catchallTarget } from "./host-routes";
import { addRecord, recordsNamed } from "./zone-records";
import { CNAME_TARGET, type ProviderKey } from "./domain-guide";
import type { CustomDomainRow } from "./domains";

const clean = (s: unknown) => String(s ?? "").trim().toLowerCase().replace(/\.$/, "");

/** The record of a hostname in our zone of its domain.
 *  made: just now; there: it was already; catchall: none of its own, its
 *  visitors come in through the domain's catch-all; missing: none; taken:
 *  other records are at the name (`at`); failed: Cloudflare didn't answer
 *  or refused (`why`). */
export interface OwnDns {
  hostname: string;
  zone: string;
  state: "made" | "there" | "catchall" | "missing" | "taken" | "failed";
  at?: string[];
  why?: string;
}

type Row = Pick<CustomDomainRow, "hostname" | "company_id"> & { zone?: string | null };

/** The zone here of a row's address, or null: not this company's, not in
 *  use, gone from the account, or the name is run by other nameservers
 *  below it (its zone in DNS is another one). "failed": we couldn't tell. */
async function zoneHere(env: Env, row: Row): Promise<{ host: string; zone: string; zoneId: string; call: <T>(method: string, path: string, body?: unknown) => ReturnType<typeof edgeCall<T>> } | { failed: OwnDns } | null> {
  const host = clean(row.hostname);
  const zone = getDomain(host, { allowPrivateDomains: true });
  if (!zone || (row.zone && clean(row.zone) !== zone)) return null;
  const owner = await zoneOwner(env.DB, zone).catch(() => null);
  if (!owner || owner.companyId !== row.company_id || !owner.zoneId) return null;
  const acct = edgeAccount(env, owner.account);
  if (!acct) return null;
  const call = <T>(method: string, path: string, body?: unknown) => edgeCall<T>(owner.account, acct.token, method, path, body);
  const path = `/zones/${encodeURIComponent(owner.zoneId)}`;
  const now = await call<{ status?: string }>("GET", path);
  if (!now.ok) {
    // The domain left our account: not ours anymore, whatever our table says
    const found = await edgeZone(owner.account, acct, zone);
    return found.ok && found.result?.id !== owner.zoneId ? null : { failed: { hostname: host, zone, state: "failed" } };
  }
  return now.result.status === "active" ? { host, zone, zoneId: owner.zoneId, call } : null;
}

/** The record of an address, read only. null: its DNS isn't here. */
export async function ownDns(env: Env, row: Row): Promise<OwnDns | null> {
  const z = await zoneHere(env, row);
  if (!z) return null;
  if ("failed" in z) return z.failed;
  const base = { hostname: z.host, zone: z.zone };
  const list = await recordsNamed(z.call<DnsRec[]>, z.zoneId, z.host, 100);
  if (!list.ok) return { ...base, state: "failed" };
  const all = (list.result || []).filter((r) => clean(r.name) === z.host);
  if (all.some((r) => r.type === "CNAME" && clean(r.content) === CNAME_TARGET)) return { ...base, state: "there" };
  // At the domain itself Cloudflare flattens the CNAME: MX, TXT and NS live next to it
  const here = z.host === z.zone ? all.filter((r) => ["A", "AAAA", "CNAME"].includes(r.type)) : all;
  if (here.length) return { ...base, state: "taken", at: here.slice(0, 5).map((r) => `${r.type} ${clean(r.content).slice(0, 100)}`) };
  // One level below a domain with a live catch-all: an address given to an app wins there (worker.ts)
  // (one still being set up, or that failed, serves nothing yet)
  const live = () => env.DB.prepare(`SELECT 1 AS x FROM domain_catchall WHERE zone = ? AND state = 'live'`).bind(z.zone).first();
  if (z.host.slice(z.host.indexOf(".") + 1) === z.zone && (await catchallTarget(env.DB, z.host).catch(() => null)) && (await live().catch(() => null))) return { ...base, state: "catchall" };
  return { ...base, state: "missing" };
}

/** The provider to go by for a company's zone: Cloudflare (ours) while the
 *  zone is the company's here and in use, whatever DNS showed (`shown`):
 *  after a move a resolver can answer the old nameservers for a day or two
 *  (their TTL), and a stored provider is from before. Only the domain as
 *  registered: a zone DNS shows delegated below it isn't ours. Cloudflare
 *  not answering (failed) keeps it ours: our table says the zone is. */
export async function providerOf(env: Env, companyId: string, zone: string, shown: ProviderKey): Promise<ProviderKey> {
  if (shown === "cloudflare") return shown;
  const z = await zoneHere(env, { hostname: zone, zone, company_id: companyId }).catch(() => null);
  return z ? "cloudflare" : shown;
}

/** Make the missing record of a preview's address, only once its hostname
 *  is made at Cloudflare: a record to us without one is Cloudflare's error
 *  1014 for every visitor. */
export async function makeOwnRecord(env: Env, row: Row & Pick<CustomDomainRow, "cf_id">): Promise<OwnDns | null> {
  if (!row.cf_id) return { hostname: clean(row.hostname), zone: clean(row.zone || getDomain(clean(row.hostname), { allowPrivateDomains: true }) || ""), state: "failed", why: "its hostname isn't made at Cloudflare yet" };
  const z = await zoneHere(env, row);
  if (!z) return null;
  if ("failed" in z) return z.failed;
  const made = await addRecord(z.call<DnsRec>, z.zoneId, { type: "CNAME", name: z.host, content: CNAME_TARGET, proxied: false, ttl: 1, comment: "OpenPolsia" });
  return made.ok ? { hostname: z.host, zone: z.zone, state: "made" } : { hostname: z.host, zone: z.zone, state: "failed", why: made.error };
}

/** The domains tool's call that adds a record. */
export const addRecordCall = (zone: string, type: string, name: string, content: string) =>
  `setupDomain {action: "addRecord", domain: "${zone}", type: "${type}", name: "${name}", content: "${content}"}`;

/** On top of a live version's steps when the DNS is here: where its records
 *  go in. `done`: nothing is left to do, so no steps below it (a record
 *  would take the name from the catch-all before its certificate is made). */
export function liveHereText(d: OwnDns): { text: string; done: boolean } {
  if (d.state === "catchall") return { text: `${d.hostname} works through the catch-all *.${d.zone}. Nothing to do: add no record for it.`, done: true };
  return {
    text:
      `${d.zone}'s DNS is here, not at a provider: put the records below in with setupDomain addRecord (the owner or an admin): domainStatus records lists them with their ids, addRecord adds one, updateRecord changes one, deleteRecord removes one. ` +
      `Change only the A, AAAA or CNAME record at a name; leave the MX and TXT records that are there alone (email). ` +
      (d.state === "there" ? `${d.hostname} itself has the right record already: leave it. ` : "") +
      `After each change run domainSteps. What the steps say about signing in somewhere doesn't apply.\n\n`,
    done: false,
  };
}

/** What is left to do for a preview's address whose DNS is here, for the AI. */
export function ownDnsText(d: OwnDns, row: Pick<CustomDomainRow, "cf_id" | "verification">): string {
  const again = `setupDomain {domain: "${d.hostname}", env: "preview"}, with its app,`;
  if (d.state === "failed") return `We couldn't read or make the record of ${d.hostname}${d.why ? ` (${d.why})` : ""}. Run ${again} again in a minute.`;
  if (d.state === "taken") return `${d.hostname} has other DNS records (${(d.at || []).join(", ")}), so we left it alone. Use another subdomain. Or, when the founder no longer needs what runs there, remove those records (setupDomain deleteRecord) and run ${again} again.`;
  if (!row.cf_id) return `${d.hostname} isn't set up at Cloudflare yet${lastError(row)}. Run ${again} again in a few minutes.`;
  if (d.state === "catchall") return `${d.hostname} works through the catch-all *.${d.zone}. Nothing to do.`;
  if (d.state === "missing") return `${d.hostname} has no record yet. Run ${again} again: it makes the record.`;
  const error = lastError(row);
  return `The record of ${d.hostname} is in place (${d.zone}'s DNS is here). Its certificate is being made, usually within minutes. Nothing to do.${error ? ` Cloudflare's last word${error}: if it stays like this, email support@firmkit.ai.` : ""}`;
}

function lastError(row: Pick<CustomDomainRow, "verification">): string {
  try {
    const e = (JSON.parse(row.verification || "{}")?.errors || []).map(String).filter(Boolean)[0];
    return e ? ` (${e.slice(0, 200)})` : "";
  } catch {
    return "";
  }
}

/** Its status in a few words (the domain page's talk of steps at a provider doesn't fit). */
export function ownDnsStatus(d: OwnDns): string {
  if (d.state === "catchall") return "works through the catch-all";
  return d.state === "made" || d.state === "there" ? "record in place, not live yet" : d.state === "taken" ? "other records are at this name" : "waiting for its record";
}
