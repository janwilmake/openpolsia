// A domain registered here for the first time (domain-sales.ts): nobody
// owned the name before, so what other companies set up on it before that
// (typed, never theirs) goes before the buyer's own rows and DNS records
// are made: addresses on the domain, its www and any name under it
// (custom_domain, domain_alias, with their hostname and certificate at
// Cloudflare), "*" (domain_wildcard), the catch-all, email (at Resend too)
// and a move of its DNS here. A company of the same founder is another
// company too. Each gets one line in its activity.
//
// A claim made later stays only when it was proven with the domain's own
// DNS, or when the same account owns both companies (needsOwnershipProof and
// boughtBy in domains.ts, from then on).
// Routing follows D1: an address is kept at most 10 s by an isolate or a
// region (app-edge.ts hostMs, app-region.ts hostsMs), so there is nothing
// to clear; the companies' own lists are read again within their minute.
import type { Env } from "../../platform/types";
import { recordAudit } from "../../platform/audit";
import { removeMailDomain } from "../email/mail-domain";
import { cleanupCatchall, type CatchallRow } from "./domain-catchall";
import { releaseDomain, type CustomDomainRow } from "./domains";
import { releaseAlias, type AliasRow } from "./domain-setup";
import { removeWildcard, wildcardName } from "./domain-wildcard";
import { deleteDns, listDns } from "./registrar";

/** The registration: whose, and since when */
interface Bought {
  domain: string;
  company_id: string;
  registered_at: string | null;
}

/** The domain (?1) or a name under it (?2), of another company (?3);
 *  tried again (?6): not what the same owner set up since. (No LIKE: D1
 *  takes patterns up to 50 bytes) */
const UNDER = (column: string) => `(${column} = ?1 OR substr(${column}, -length(?2)) = ?2) AND company_id != ?3
  AND (?6 = 0 OR COALESCE(created_at, '') < ?4 OR company_id NOT IN (SELECT id FROM "company" WHERE user_id = (SELECT user_id FROM "company" WHERE id = ?3)))`;
/** Made before the registration (?4), or by ?5 without a proof (connectDomain
 *  marks an address that needs none verified the moment it is made). */
const UNPROVEN = `(COALESCE(created_at, '') < ?4 OR verified_at IS NULL OR (verified_at = created_at AND created_at < ?5))`;

async function claimsOn(db: D1Database, b: Bought, o: { until: string; again: boolean }) {
  const args = [b.domain, "." + b.domain, b.company_id, b.registered_at || o.until, o.until, o.again ? 1 : 0];
  const all = async <T>(sql: string) => (await db.prepare(sql).bind(...args).all<T>()).results || [];
  const [aliases, addresses, wildcards, catchalls, mail, zones, moves] = await Promise.all([
    all<AliasRow>(`SELECT * FROM domain_alias WHERE ${UNDER("hostname")} AND ${UNPROVEN}`),
    all<CustomDomainRow>(`SELECT * FROM custom_domain WHERE ${UNDER("hostname")} AND ${UNPROVEN}`),
    all<{ zone: string; company_id: string }>(
      `SELECT zone, company_id FROM domain_wildcard WHERE ${UNDER("zone")} AND (created_at < ?4 OR verified_at IS NULL OR (proof = 'new' AND created_at < ?5))`
    ),
    all<CatchallRow>(`SELECT * FROM domain_catchall WHERE ${UNDER("zone")}`),
    all<{ domain: string; company_id: string }>(`SELECT domain, company_id FROM mail_domain WHERE ${UNDER("domain")} AND (created_at < ?4 OR status != 'verified')`),
    all<{ zone: string; company_id: string; zone_id: string; source: string }>(`SELECT zone, company_id, zone_id, source FROM owned_zone WHERE ${UNDER("zone")}`),
    all<{ zone: string; company_id: string; zone_id: string }>(`SELECT zone, company_id, zone_id FROM dns_move WHERE ${UNDER("zone")}`)
  ]);
  return { aliases, addresses, wildcards, catchalls, mail, zones, moves };
}

/** From now on the names under the domain were last the buyer's: the buyer
 *  needs no proof for them. */
async function historyTo(db: D1Database, b: Bought) {
  await db
    .prepare(`UPDATE domain_history SET last_company_id = ?3 WHERE (hostname = ?1 OR substr(hostname, -length(?2)) = ?2) AND last_company_id IS NOT ?3`)
    .bind(b.domain, "." + b.domain, b.company_id)
    .run();
}

type Released = { ok: true } | { ok: false; error: string };

/** The records another company's DNS move put in the domain's zone here
 *  go with it, then its rows. A zone an admin gave a company stays. */
async function releaseZone(env: Env, z: { zone: string; company_id: string; zone_id: string; source?: string }): Promise<Released> {
  if (z.source && z.source !== "dns-move") return { ok: false, error: "the zone was given to a company by hand" };
  const list = await listDns(env, z.zone_id);
  if (!list.ok && list.status !== 404) return { ok: false, error: "its DNS zone couldn't be read" };
  for (const r of (list.ok && list.result) || []) {
    if (r.type === "NS" || r.type === "SOA") continue;
    const d = await deleteDns(env, z.zone_id, r.id!);
    if (!d.ok && d.status !== 404) return { ok: false, error: "a DNS record couldn't be removed" };
  }
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM owned_zone WHERE zone = ? AND company_id = ?`).bind(z.zone, z.company_id),
    env.DB.prepare(`DELETE FROM dns_move WHERE zone = ? AND company_id = ?`).bind(z.zone, z.company_id)
  ]);
  return { ok: true };
}

/** Release every other company's claim on a domain just registered here.
 *  Each on its own: one that fails keeps its row, the rest still go, and
 *  asking again does what is left. Read again at the end: one made
 *  meanwhile goes too. ok only when none is left. `until`: one made after
 *  the registration without a proof goes when it is from before this (we
 *  didn't know yet that it was bought); later ones needed a proof, or are
 *  the buyer's, moved to another company. `again`: a release tried again:
 *  what the same owner's companies set up since the registration stays (the
 *  owner may, without a proof: boughtBy in domains.ts). */
export async function releaseClaims(env: Env, b: Bought, o: { until: string; again: boolean }): Promise<Released> {
  const gone = new Map<string, Set<string>>();
  let failed: string | null = null;
  const release = async (companyId: string, what: string, run: () => Promise<Released>) => {
    const r = await run().catch((e): Released => ({ ok: false, error: String((e as Error)?.message || e) }));
    if (!r.ok) {
      failed = r.error;
      console.log("claim on a bought domain not released", r.error.slice(0, 120));
    } else gone.set(companyId, (gone.get(companyId) || new Set()).add(what));
  };
  let left = true;
  for (let pass = 0; left && !failed && pass < 3; pass++) {
    await historyTo(env.DB, b);
    const c = await claimsOn(env.DB, b, o);
    left = Object.values(c).some((rows) => rows.length);
    for (const z of [...c.zones, ...c.moves]) await release(z.company_id, `the DNS move of ${z.zone}`, () => releaseZone(env, z));
    for (const w of c.wildcards) await release(w.company_id, wildcardName(w.zone), async () => (await removeWildcard(env.DB, w.company_id, w.zone), { ok: true }));
    for (const a of c.catchalls) {
      await release(a.company_id, wildcardName(a.zone), async () => {
        const r = await cleanupCatchall(env, a);
        return r.ok ? { ok: true } : { ok: false, error: r.error || "the catch-all is still being removed" };
      });
    }
    for (const a of c.aliases) await release(a.company_id, a.hostname, () => releaseAlias(env, a, false));
    for (const d of c.addresses) await release(d.company_id, d.hostname, () => releaseDomain(env, d, false));
    for (const m of c.mail) await release(m.company_id, `email on ${m.domain}`, () => removeMailDomain(env, m.company_id, false, { domain: m.domain }));
  }
  if (gone.size) {
    await historyTo(env.DB, b);
    for (const [companyId, names] of gone) {
      console.log("claims on a bought domain released", names.size);
      const list = [...names].slice(0, 6).join(", ") + (names.size > 6 ? ` and ${names.size - 6} more` : "");
      await recordAudit(env.DB, { companyId, kind: "system", signedIn: "system", action: "domain.released", detail: `${b.domain} was bought by another company, so it was removed here: ${list}.` });
    }
  }
  return failed || left ? { ok: false, error: failed || "claims on it keep coming" } : { ok: true };
}

/** What companies of other owners have on the domain or a name under it.
 *  (A query each: D1 takes at most 5 in one UNION.) */
export async function claimsLeft(db: D1Database, b: { domain: string; company_id: string }): Promise<{ company_id: string; name: string }[]> {
  const from = async (table: string, column: string, what: string) => {
    const { results } = await db
      .prepare(
        `SELECT ${column} AS name, company_id FROM ${table} WHERE (${column} = ?1 OR substr(${column}, -length(?2)) = ?2)
         AND company_id NOT IN (SELECT id FROM "company" WHERE id = ?3 OR user_id = (SELECT user_id FROM "company" WHERE id = ?3)) ORDER BY 1 LIMIT 20`
      )
      .bind(b.domain, "." + b.domain, b.company_id)
      .all<{ name: string; company_id: string }>();
    return (results || []).map((r) => ({ company_id: r.company_id, name: what + r.name }));
  };
  return (
    await Promise.all([
      from("custom_domain", "hostname", ""),
      from("domain_alias", "hostname", ""),
      from("domain_wildcard", "zone", "*."),
      from("domain_catchall", "zone", "the catch-all of "),
      from("mail_domain", "domain", "email on "),
      from("owned_zone", "zone", "the DNS of "),
      from("dns_move", "zone", "a DNS move of ")
    ])
  ).flat();
}

/** One of these names is an address, or goes to one, of another company. */
export async function heldByOther(db: D1Database, names: string[], companyId: string): Promise<boolean> {
  const list = names.map((_, i) => `?${i + 2}`).join(", ");
  const r = await db
    .prepare(
      `SELECT 1 AS x FROM (SELECT company_id FROM custom_domain WHERE hostname IN (${list}) UNION ALL SELECT company_id FROM domain_alias WHERE hostname IN (${list})) h
       JOIN "company" c ON c.id = h.company_id WHERE h.company_id != ?1 LIMIT 1`
    )
    .bind(companyId, ...names)
    .first();
  return !!r;
}

/** Which of these names are this company's: made at Cloudflare or not yet. */
export async function heldNames(db: D1Database, names: string[], companyId: string): Promise<Map<string, boolean>> {
  const list = names.map((_, i) => `?${i + 2}`).join(", ");
  const { results } = await db
    .prepare(
      `SELECT hostname, cf_id FROM custom_domain WHERE company_id = ?1 AND hostname IN (${list})
       UNION ALL SELECT hostname, cf_id FROM domain_alias WHERE company_id = ?1 AND hostname IN (${list})`
    )
    .bind(companyId, ...names)
    .all<{ hostname: string; cf_id: string | null }>();
  return new Map((results || []).map((r) => [r.hostname, !!r.cf_id]));
}
