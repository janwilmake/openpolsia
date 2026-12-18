// Does this company control a domain right now: a TXT record with a new code
// on it, made for one confirmation (claude-org.ts: who may come in by an
// address on it). Not what we know of the domain from before (its email's or
// website's records): those say what was true once, and go along when a new
// owner copies the old DNS. A code asked for after the domain changed hands
// can only be put there by who has it now.
import { edgeAccount, edgeCall, zoneOwner } from "../capabilities/domains/domain-catchall";
import type { Env } from "./types";

export interface DomainCode {
  /** The record's first label: a new name for each code, so no resolver
   *  remembers that there was nothing */
  name: string;
  value: string;
  /** When it was made (ms) */
  at: number;
  /** Where we put it ourselves (the domain's DNS is in our account) */
  ours?: { account: "registrar" | "platform"; zone: string; id: string } | null;
}
/** A code can be confirmed this long */
export const CODE_MS = 24 * 3600_000;
const LOOKUP_MS = 3000;
const RESOLVERS = ["https://cloudflare-dns.com/dns-query", "https://dns.google/resolve"];

const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
export const newCode = (now = Date.now()): DomainCode => ({ name: `_firmkit-${hex(3)}`, value: `firmkit-team=${hex(12)}`, at: now });
/** A TXT value that is such a code (any domain's, old or new): who may come
 *  in is the owner's, so an admin doesn't touch one (domain-sales.ts). */
export const isTeamCode = (value: string): boolean => /firmkit-team=/i.test(value);
export const codeRecord = (domain: string, c: DomainCode) => ({ type: "TXT", name: `${c.name}.${domain}`, value: c.value });

/** yes: there now. no: both resolvers say clearly that it isn't. unknown: not
 *  enough of them could say. */
export type Proof = "yes" | "no" | "unknown";

/** A name as DNS compares it: any case, with or without the final dot */
const plainName = (s: unknown) => String(s ?? "").trim().toLowerCase().replace(/\.$/, "");

/** The one place the code is read: the confirm, the daily look, and also where
 *  we made the record ourselves. Only a TXT record at exactly this name
 *  counts. A resolver follows a CNAME and gives what its target says (another
 *  name), and that target can be someone else's: with "*.example.com" pointing
 *  at a host of theirs, they would answer for example.com. So "alias": the name
 *  is a CNAME, which proves nothing, whatever else is in the answer. */
async function ask(resolver: string, name: string, value: string): Promise<Proof | "alias"> {
  try {
    const res = await fetch(`${resolver}?name=${encodeURIComponent(name)}&type=TXT`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(LOOKUP_MS) });
    if (!res.ok) return "unknown";
    const j = (await res.json()) as { Status?: number; Answer?: { name?: string; type?: number; data?: string }[] };
    // (0: found, 3: no such name; anything else is no answer)
    if (j.Status !== 0 && j.Status !== 3) return "unknown";
    const here = (j.Answer || []).filter((a) => plainName(a.name) === plainName(name));
    if (here.some((a) => a.type === 5)) return "alias";
    return here.some((a) => a.type === 16 && String(a.data).trim().replace(/"\s*"/g, "").replace(/^"|"$/g, "") === value) ? "yes" : "no";
  } catch {
    return "unknown";
  }
}

/** Is the code in the domain's DNS now? */
export async function codeInDns(domain: string, c: Pick<DomainCode, "name" | "value">): Promise<Proof> {
  const said = await Promise.all(RESOLVERS.map((r) => ask(r, `${c.name}.${domain}`, c.value)));
  if (said.includes("alias")) return "no";
  return said.includes("yes") ? "yes" : said.every((p) => p === "no") ? "no" : "unknown";
}

/** The domain's DNS is in our account, for this company (bought or moved
 *  here): the record made by us, so there is no extra step. null: it isn't,
 *  or it didn't work (then they add it). The confirm still asks the DNS. */
export async function putCode(env: Env, companyId: string, domain: string, c: DomainCode): Promise<DomainCode["ours"]> {
  try {
    const owner = await zoneOwner(env.DB, domain);
    const acct = owner && owner.companyId === companyId && owner.zoneId ? edgeAccount(env, owner.account) : null;
    if (!owner || !acct) return null;
    const rec = codeRecord(domain, c);
    const r = await edgeCall<{ id: string }>(owner.account, acct.token, "POST", `/zones/${encodeURIComponent(owner.zoneId!)}/dns_records`, { type: "TXT", name: rec.name, content: `"${rec.value}"`, ttl: 60, comment: "Claude team" });
    return r.ok && r.result?.id ? { account: owner.account, zone: owner.zoneId!, id: r.result.id } : null;
  } catch (e) {
    console.error("domain code not put in our DNS", String((e as Error)?.message || e).slice(0, 120));
    return null;
  }
}

/** A code we put there that isn't needed any more (best effort) */
export async function dropCode(env: Env, ours: DomainCode["ours"]): Promise<void> {
  const acct = ours ? edgeAccount(env, ours.account) : null;
  if (ours && acct) await edgeCall(ours.account, acct.token, "DELETE", `/zones/${encodeURIComponent(ours.zone)}/dns_records/${encodeURIComponent(ours.id)}`).catch(() => null);
}
