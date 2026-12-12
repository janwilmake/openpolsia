// An address in a zone that is the company's here (a domain bought or moved
// here, an admin's grant, Use Firmkit DNS): nobody has to go to a provider,
// the zone is in our account.
//
// A preview's address (setupDomain env "preview"): we make its record. Only
// a missing one: a CNAME to our target, DNS only (Cloudflare for SaaS serves
// the hostname). Any other record at the name stays as it is, also MX or TXT
// (a CNAME next to them would take their answers).
//
// A live version's address: never made by us, as adding or changing it can
// take a working site down for minutes (its certificate comes first,
// domain-move.ts). ownDnsText names the domains tool's calls instead, in
// the right order.
//
// Read only for the company that owns the zone, while the zone is in use
// (active: its nameservers are ours) and still in the account.

import { getDomain } from "tldts";
import type { Env } from "../../platform/types";
import { edgeAccount, edgeCall, edgeZone, getCatchall, zoneOwner, type DnsRec } from "./domain-catchall";
import { CNAME_TARGET } from "./domain-guide";
import type { CustomDomainRow } from "./domains";
import type { MoveView } from "./domain-move";

const clean = (s: unknown) => String(s ?? "").trim().toLowerCase().replace(/\.$/, "");
/** An address that isn't live this long after it was connected isn't "usually minutes" anymore */
const SETTLE_MS = 48 * 3600_000;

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
async function zoneHere(env: Env, row: Row): Promise<{ host: string; zone: string; path: string; call: <T>(method: string, path: string, body?: unknown) => ReturnType<typeof edgeCall<T>> } | { failed: OwnDns } | null> {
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
  return now.result.status === "active" ? { host, zone, path, call } : null;
}

/** The record of an address, read only. null: its DNS isn't here. */
export async function ownDns(env: Env, row: Row): Promise<OwnDns | null> {
  const z = await zoneHere(env, row);
  if (!z) return null;
  if ("failed" in z) return z.failed;
  const base = { hostname: z.host, zone: z.zone };
  const list = await z.call<DnsRec[]>("GET", `${z.path}/dns_records?name=${encodeURIComponent(z.host)}&per_page=100`);
  if (!list.ok) return { ...base, state: "failed" };
  const all = (list.result || []).filter((r) => clean(r.name) === z.host);
  if (all.some((r) => r.type === "CNAME" && clean(r.content) === CNAME_TARGET)) return { ...base, state: "there" };
  // At the domain itself Cloudflare flattens the CNAME: MX, TXT and NS live next to it
  const here = z.host === z.zone ? all.filter((r) => ["A", "AAAA", "CNAME"].includes(r.type)) : all;
  if (here.length) return { ...base, state: "taken", at: here.slice(0, 5).map((r) => `${r.type} ${clean(r.content).slice(0, 100)}`) };
  // One level below a domain with a live catch-all: an address given to an app wins there (worker.ts)
  if (z.host.slice(z.host.indexOf(".") + 1) === z.zone && z.host !== "www." + z.zone) {
    const c = await getCatchall(env.DB, z.zone).catch(() => null);
    if (c?.state === "live" && c.company_id === row.company_id) return { ...base, state: "catchall" };
  }
  return { ...base, state: "missing" };
}

/** Make the missing record of a preview's address (the caller made its
 *  hostname at Cloudflare first). */
export async function makeOwnRecord(env: Env, row: Row): Promise<OwnDns | null> {
  const z = await zoneHere(env, row);
  if (!z) return null;
  if ("failed" in z) return z.failed;
  const made = await z.call<DnsRec>("POST", `${z.path}/dns_records`, { type: "CNAME", name: z.host, content: CNAME_TARGET, proxied: false, ttl: 1, comment: "OpenPolsia" });
  return made.ok ? { hostname: z.host, zone: z.zone, state: "made" } : { hostname: z.host, zone: z.zone, state: "failed", why: made.error };
}

/** The domains tool's call that adds a record. */
export const addRecordCall = (zone: string, type: string, name: string, content: string) =>
  `domains {action: "addRecord", domain: "${zone}", type: "${type}", name: "${name}", content: "${content}"}`;

/** Point a name to us: add its record, or change what is there. */
function pointCall(d: OwnDns): string {
  if (d.state !== "taken") return addRecordCall(d.zone, "CNAME", d.hostname, CNAME_TARGET);
  const more = (d.at || []).length > 1 ? " (delete the other records at that name first: deleteRecord)" : "";
  return `domains {action: "dns", domain: "${d.zone}"} gives the id of the record at ${d.hostname}, then domains {action: "updateRecord", domain: "${d.zone}", id, type: "CNAME", content: "${CNAME_TARGET}"}${more}`;
}

/** What is left to do for an address whose DNS is here, for the AI. `bare`:
 *  its bare domain, when that isn't live; `proof`: our ownership records, while needed; `move`: it
 *  still serves a site elsewhere (domain-move.ts). */
export function ownDnsText(
  d: OwnDns,
  row: Pick<CustomDomainRow, "cf_id" | "verified_at" | "verification" | "created_at">,
  more: { bare?: OwnDns | null; proof?: { fqdn: string; value: string }[]; move?: MoveView | null } = {}
): string {
  const here = `${d.zone}'s DNS is here, so no provider is needed (the domains tool is the owner's).`;
  const { bare, move, proof = [] } = more;
  if (d.state === "failed") return `We couldn't read or make the record of ${d.hostname}${d.why ? ` (${d.why})` : ""}. Run domainSteps again in a minute. ${here}`;
  // Before its Cloudflare hostname exists a record would only show an error
  if (!row.verified_at && proof.length) return `${d.hostname} was connected to another company before: first prove it's yours. Run ${proof.map((r) => addRecordCall(d.zone, "TXT", r.fqdn, r.value)).join(" and ")}, then domainSteps. ${here}`;
  if (!row.cf_id) return `${d.hostname} isn't set up at Cloudflare yet${lastError(row)}. Run domainSteps again in a few minutes; add no record before that.`;
  // What still points elsewhere (nothing: the move is as good as done)
  const points = (move?.changes || []).map((c) => [d, bare].find((x) => x && x.hostname === c.fqdn)).filter((x): x is OwnDns => !!x && (x.state === "taken" || x.state === "missing"));
  if (move && points.length && d.state !== "catchall") {
    const first = move.records.filter((r) => r.seen !== true && r.fqdn).map((r) => addRecordCall(d.zone, r.type, r.fqdn!, r.value.replace(/\.$/, "")));
    return [
      `${d.hostname} still shows another site. Move it without downtime, with the founder's yes. ${here}`,
      move.step === "records"
        ? `1. ${first.length ? `Run ${first.join(" and ")}.` : move.records.length ? "The certificate's records are in place." : "Cloudflare is preparing the certificate's records: domainSteps shows them in a minute."} Then wait until domainSteps says the certificate is ready.`
        : "1. The certificate is ready.",
      `2. ${move.step === "records" ? "Only then switch" : "Switch now"}: ${points.map(pointCall).join("; ")}.`
    ].join("\n");
  }
  const bareLine = bare && bare.state === "missing" ? ` The bare domain ${bare.hostname} (it goes on to ${d.hostname}) needs one too: ${pointCall(bare)}.` : bare && bare.state === "taken" ? ` The bare domain ${bare.hostname} points elsewhere (${(bare.at || []).join(", ")}); with the founder's yes: ${pointCall(bare)}.` : "";
  if (d.state === "catchall") return `${d.hostname} works through the catch-all *.${d.zone}. Nothing to do.`;
  if (d.state === "made" || d.state === "there") {
    const how = `The record of ${d.hostname} is in place. ${d.zone}'s DNS is here.`;
    const late = Date.now() - Date.parse(row.created_at) > SETTLE_MS;
    const error = lastError(row);
    return `${how} ${late ? `It still isn't live after ${SETTLE_MS / 3600_000} hours${error}: that's on our side, email support@firmkit.cc with the address.` : `Its certificate is being made, usually within minutes${error ? `; Cloudflare says${error}` : ""}.${bareLine ? "" : " Nothing to do."}`}${bareLine}`;
  }
  if (d.state === "taken") return `${d.hostname} has other DNS records: ${(d.at || []).join(", ")}. ${here} Only when the founder no longer needs what they do: ${pointCall(d)}. Or use another subdomain.${bareLine}`;
  return `${d.hostname} needs one record: ${pointCall(d)}.${bareLine} ${here}`;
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
