// Is a domain still this company's, asked now where the proof is: in the
// domain's own DNS, at Cloudflare or at the registrar. For what outlives the
// day a domain was connected (claude-org.ts: who may come in by an address on
// it). The rows we keep say what was true once: verified email isn't checked
// again after its first days (mail-domain.ts checkMailDomains), and a TXT
// proof never runs out (domain-wildcard.ts).
import { doh } from "../capabilities/domains/domain-dns";
import { CNAME_TARGET } from "../capabilities/domains/domain-guide";
import { reachesUsNow, type ReachRow } from "../capabilities/domains/domain-reach";
import { getCustomHostname, isNotFound, txtName, txtValue } from "../capabilities/domains/domains";
import { getRegistration } from "../capabilities/domains/registrar";
import { storedRecords } from "../capabilities/email/mail-domain";
import type { Env } from "./types";

/** SQL: what we keep says company c has domain d itself:
 *  - email on it is verified (its own DKIM key is in its DNS),
 *  - it was bought here by this company,
 *  - its TXT record, or Connect with Cloudflare, proved the zone, or
 *  - the domain itself (not www or another name in it) is live on one of the
 *    company's apps, now: not lapsed, whether or not its founder was told.
 *  An address's verified_at alone proves nothing: one nobody had before gets
 *  it at once (domains.ts needsOwnershipProof). Not enough by itself:
 *  proofNow. */
const MAIL = (c: string, d: string) => `FROM mail_domain x WHERE x.domain = ${d} AND x.company_id = ${c} AND x.status = 'verified'`;
const BOUGHT = (c: string, d: string) => `FROM domain_registration x WHERE x.domain = ${d} AND x.company_id = ${c} AND x.state = 'registered' AND x.sandbox = 0 AND x.imported_at IS NULL AND x.missing_since IS NULL`;
const ZONE = (c: string, d: string) => `FROM domain_wildcard x WHERE x.zone = ${d} AND x.company_id = ${c} AND x.verified_at IS NOT NULL AND x.proof IN ('txt', 'cloudflare')`;
const ADDRESS = (c: string, d: string) => `FROM custom_domain x WHERE x.hostname = ${d} AND x.company_id = ${c} AND x.verified_at IS NOT NULL AND x.active_at IS NOT NULL AND x.status = 'active' AND x.lapsed_at IS NULL AND x.added_by IS NULL`;
const ALIAS = (c: string, d: string) => `FROM domain_alias x WHERE x.hostname = ${d} AND x.company_id = ${c} AND x.verified_at IS NOT NULL AND x.active_at IS NOT NULL AND x.status = 'active'`;
export const KEPT_PROOF_SQL = (c: string, d: string) => `(${[MAIL, BOUGHT, ZONE, ADDRESS, ALIAS].map((f) => `EXISTS (SELECT 1 ${f(c, d)})`).join(" OR ")})`;

/** yes: there now. no: a clear answer that it isn't. unknown: nobody could say. */
export type Proof = "yes" | "no" | "unknown";

/** One record's values at this name, at both resolvers: there when either has
 *  it, gone only when every one that answers says so. */
async function inDns(name: string, type: "TXT" | "CNAME", same: (value: string) => boolean): Promise<Proof> {
  const code = type === "TXT" ? 16 : 5;
  let clear = false;
  for (const r of ["cf", "google"] as const) {
    const a = await doh(name, type, r);
    // (0: found, 3: no such name; anything else is no answer)
    if (!a || (a.status !== 0 && a.status !== 3)) continue;
    clear = true;
    if (a.answers.some((x) => x.type === code && same(type === "TXT" ? x.data.trim().replace(/"\s*"/g, "").replace(/^"|"$/g, "") : x.data.trim().toLowerCase().replace(/\.$/, "")))) return "yes";
  }
  return clear ? "no" : "unknown";
}

/** The domain's own DKIM key, made for this company alone (mail-domain.ts) */
async function mailNow(row: { records: string | null }): Promise<Proof> {
  const keys = storedRecords(row).filter((r) => r.purpose === "DKIM" && (r.type === "TXT" || r.type === "CNAME") && r.value.length >= 20);
  if (!keys.length) return "no";
  const plain = (s: string) => s.replace(/\s+/g, "");
  const each = await Promise.all(
    keys.map((k) =>
      inDns(k.fqdn, k.type as "TXT" | "CNAME", (v) => {
        const [got, want] = [plain(v), plain(k.value)];
        // (doh keeps 300 characters: a longer key is compared as far)
        return got === want || (got.length >= 200 && want.startsWith(got));
      })
    )
  );
  return each.every((p) => p === "yes") ? "yes" : each.includes("no") ? "no" : "unknown";
}

/** The domain itself is served by us: Cloudflare says active, and it reaches
 *  us, by its DNS or (behind Cloudflare's proxy) by asking the address
 *  (domain-reach.ts) */
async function servedNow(env: Env, row: ReachRow): Promise<Proof> {
  if (!row.cf_id) return "no";
  const at = await getCustomHostname(env, row.cf_id);
  if (!at.ok) return isNotFound(at) ? "no" : "unknown";
  if (at.result.status !== "active") return "no";
  const reach = await reachesUsNow(env, row);
  if (reach) return reach === true ? "yes" : "unknown";
  // It doesn't reach us: only when both its answer and ours are clear
  const clear = async (name: string, some: boolean) => {
    for (const r of ["cf", "google"] as const) {
      const a = await doh(name, "A", r);
      if (a && (a.status === 0 || a.status === 3) && (!some || a.answers.length)) return true;
    }
    return false;
  };
  return (await clear(row.hostname, false)) && (await clear(CNAME_TARGET, true)) ? "no" : "unknown";
}

async function boughtNow(env: Env, domain: string): Promise<Proof> {
  const r = await getRegistration(env, false, domain);
  if (r.ok && r.result) return !r.result.status || r.result.status === "active" ? "yes" : "no";
  return r.status === 404 ? "no" : "unknown";
}

/** Does company c have domain d now: any one proof is enough. Asks outside
 *  (DNS, Cloudflare): at a confirm and about once a day, not on a call. */
export async function proofNow(env: Env, companyId: string, domain: string): Promise<Proof> {
  const db = env.DB;
  const row = <T>(sql: string) => db.prepare(sql).bind(companyId, domain).first<T>();
  let unsure = false;
  const tries: (() => Promise<Proof>)[] = [
    async () => {
      const m = await row<{ records: string | null }>(`SELECT x.records ${MAIL("?1", "?2")}`);
      return m ? mailNow(m) : "no";
    },
    async () => {
      const z = await row<{ token: string; proof: string }>(`SELECT x.token, x.proof ${ZONE("?1", "?2")}`);
      if (!z) return "no";
      // Connect with Cloudflare leaves no TXT: its "*" record to us is what stays
      const txt = await inDns(txtName(domain), "TXT", (v) => v === txtValue(z.token));
      return txt === "yes" || z.proof !== "cloudflare" ? txt : inDns(`op-${crypto.randomUUID().slice(0, 12)}.${domain}`, "CNAME", (v) => v === CNAME_TARGET);
    },
    async () => ((await row(`SELECT 1 AS x ${BOUGHT("?1", "?2")}`)) ? boughtNow(env, domain) : "no"),
    async () => {
      const a = await row<ReachRow>(`SELECT x.* ${ADDRESS("?1", "?2")}`);
      return a ? servedNow(env, a) : "no";
    },
    async () => {
      const a = await row<ReachRow>(`SELECT x.* ${ALIAS("?1", "?2")}`);
      return a ? servedNow(env, a) : "no";
    }
  ];
  for (const t of tries) {
    const p = await t().catch((e): Proof => (console.error("domain proof not read", String((e as Error)?.message || e).slice(0, 120)), "unknown"));
    if (p === "yes") return "yes";
    if (p === "unknown") unsure = true;
  }
  return unsure ? "unknown" : "no";
}
