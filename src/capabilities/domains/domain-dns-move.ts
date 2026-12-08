// Use Firmkit DNS: a domain registered elsewhere gets its DNS zone in the
// registrar account (setupDomain with firmkitDns, mcp-dashboard.ts).
//   1. startDnsMove makes the zone, copies in the records that public DNS
//      shows (MX, SPF, DKIM, DMARC, www, common names, the addresses
//      connected here, a "*"; DNS-only, as they were) and answers with the 2
//      nameservers Cloudflare gave it. Nothing changes for the domain until
//      the founder sets those at their registrar.
//   2. The cron (dnsMoveTick, every 15 minutes) asks Cloudflare about each
//      pending zone. Once it is active, the nameservers were changed by
//      whoever controls the domain: the zone becomes the company's
//      (owned_zone, source 'dns-move'), so the catch-all
//      (domain-catchall.ts) works on it. A move pending for 14 days, or of a
//      company deleted since, is dropped and its zone deleted. An active
//      zone whose nameservers moved away again stops being the company's.
// The proof is the activation itself; until then the company owns nothing.
// One move per domain: another company takes a pending move over only with
// a TXT record _firmkit.<zone> = "firmkit-dns=<its company id>" at the
// domain's current DNS (so nobody can hold a domain they don't control).
// Refused: a domain registered here, a zone already in our accounts. Same
// plan rule as an own domain (eligibleSql); 3 moves per company a day (paid: 10x).
// DNS answers are untrusted text from the internet: checked by shape, only
// ever written as records of the zone being made.
import type { Env } from "../../platform/types";
import { reserveDailyLimit } from "../../platform/caps";
import { isPaidCompany, paidCeiling, payLifts } from "../../platform/paid-limits";
import { eligibleSql } from "./domains";
import { cleanZone } from "./domain-catchall";
import { doh } from "./domain-dns";
import { addRecords, keyOf, type CopyRecord } from "./domain-admin";
import { activationCheck, createZone, deleteZone, findRegistrarZone, getZone, listDns, registrarConfigured } from "./registrar";

const DAY = 86_400_000;
export const DNS_MOVES_PER_DAY = 3;
export const DNS_MOVE_PENDING_DAYS = 14;

export interface DnsMoveRow {
  zone: string;
  company_id: string;
  zone_id: string;
  name_servers: string;
  state: "pending" | "active";
  copied: string | null;
  created_by: string | null;
  created_at: string;
  checked_at: string | null;
  activated_at: string | null;
}

/** The names looked up in public DNS, below the zone ("" is the zone
 *  itself), with the types asked. A CNAME answer stands for the name. */
const SCAN: [string, ("A" | "AAAA" | "CNAME" | "MX" | "TXT")[]][] = [
  ["", ["A", "AAAA", "MX", "TXT"]],
  ["www", ["A", "AAAA"]],
  ...["mail", "smtp", "imap", "pop", "webmail", "autodiscover", "autoconfig", "ftp", "blog", "shop", "app", "api", "docs", "status", "email", "links", "go"].map(
    (n): [string, ("A" | "AAAA" | "CNAME" | "MX" | "TXT")[]] => [n, ["A", "AAAA"]]
  ),
  ["_dmarc", ["TXT"]],
  ["_mta-sts", ["TXT"]],
  ["_smtp._tls", ["TXT"]],
  ["_github-pages-challenge", ["TXT"]],
  ["send", ["MX", "TXT"]],
  ["bounce", ["A", "MX", "TXT"]],
  ...["google", "selector1", "selector2", "k1", "k2", "k3", "default", "s1", "s2", "fm1", "fm2", "fm3", "mail", "dkim", "resend", "protonmail", "protonmail2", "protonmail3", "mandrill", "zoho", "sig1", "smtp", "mxvault"].map(
    (s): [string, ("A" | "AAAA" | "CNAME" | "MX" | "TXT")[]] => [`${s}._domainkey`, ["TXT"]]
  )
];
const TYPE_NO = { A: 1, CNAME: 5, MX: 15, TXT: 16, AAAA: 28 } as const;

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IPV6 = /^[0-9a-f:.]{2,45}$/i;
const NAME = /^(?=.{1,253}$)([a-z0-9_]([a-z0-9_-]{0,62})?\.)*[a-z0-9_]([a-z0-9_-]{0,62})?$/i;
const host = (s: string) => s.trim().toLowerCase().replace(/\.$/, "");

/** One DNS answer as a record of the new zone, or null when its shape is wrong */
function recordOf(name: string, type: keyof typeof TYPE_NO, data: string): CopyRecord | null {
  if (type === "A") return IPV4.test(data) ? { type, name, content: data, ttl: 1, proxied: false } : null;
  if (type === "AAAA") return IPV6.test(data) && data.includes(":") ? { type, name, content: data.toLowerCase(), ttl: 1, proxied: false } : null;
  if (type === "CNAME") {
    const t = host(data);
    return NAME.test(t) ? { type, name, content: t, ttl: 1, proxied: false } : null;
  }
  if (type === "MX") {
    const m = data.trim().match(/^(\d{1,5})\s+(\S+)$/);
    const t = m ? host(m[2]) : "";
    return m && (NAME.test(t) || t === "") && Number(m[1]) <= 65535 ? { type, name, content: t || ".", priority: Number(m[1]), ttl: 1 } : null;
  }
  // TXT: the quoted strings as the resolver gives them (up to 2048 characters)
  return data.length && data.length <= 2048 ? { type, name, content: data, ttl: 1 } : null;
}

/** What public DNS shows for the zone's usual names, the given extra
 *  hostnames and a "*" (a name nobody would use answering). */
export async function scanPublicDns(zone: string, extra: string[] = [], probe = crypto.randomUUID().slice(0, 12)): Promise<{ records: CopyRecord[]; unreachable: number }> {
  const out = new Map<string, CopyRecord>();
  let unreachable = 0;
  const names: [string, ("A" | "AAAA" | "CNAME" | "MX" | "TXT")[]][] = [
    ...SCAN.map(([n, t]): [string, typeof t] => [n ? `${n}.${zone}` : zone, t]),
    ...extra.filter((h) => h.endsWith(`.${zone}`)).map((h): [string, ("A" | "AAAA" | "CNAME" | "MX" | "TXT")[]] => [h, ["A", "AAAA"]])
  ];
  const seen = new Set<string>();
  const look = async (fqdn: string, as: string, types: ("A" | "AAAA" | "CNAME" | "MX" | "TXT")[]) => {
    for (const type of types) {
      const r = await doh(fqdn, type);
      if (!r) {
        unreachable++;
        continue;
      }
      const cname = r.answers.find((a) => a.name === fqdn && a.type === TYPE_NO.CNAME);
      if (cname) {
        const rec = recordOf(as, "CNAME", cname.data);
        if (rec) out.set(keyOf(rec), rec);
        return; // a CNAME is the name's only record
      }
      for (const a of r.answers.filter((x) => x.name === fqdn && x.type === TYPE_NO[type])) {
        const rec = recordOf(as, type, a.data);
        if (rec) out.set(keyOf(rec), rec);
      }
    }
  };
  for (const [fqdn, types] of names) {
    if (seen.has(fqdn)) continue;
    seen.add(fqdn);
    await look(fqdn, fqdn, types);
  }
  // A "*": a made-up name that answers
  await look(`fk-${probe}.${zone}`, `*.${zone}`, ["A", "AAAA"]);
  return { records: [...out.values()], unreachable };
}

type Out = { ok: true; [k: string]: unknown } | { ok: false; error: string; status: number };

export async function getDnsMove(db: D1Database, zone: string): Promise<DnsMoveRow | null> {
  return db
    .prepare(`SELECT * FROM dns_move WHERE zone = ?`)
    .bind(zone)
    .first<DnsMoveRow>()
    .catch((e) => {
      if (/no such table/i.test(String(e))) return null;
      throw e;
    });
}

const nsOf = (row: DnsMoveRow): string[] => {
  try {
    return JSON.parse(row.name_servers);
  } catch {
    return [];
  }
};

/** The move as the founder sees it (setupDomain, domainSteps) */
export function dnsMoveView(row: DnsMoveRow, now = Date.now()) {
  const ns = nsOf(row);
  if (row.state === "active") return { zone: row.zone, state: "active", nameServers: ns, activeSince: row.activated_at, note: `${row.zone}'s DNS is at Firmkit: the catch-all (*.${row.zone}) works on it.` };
  const left = Math.max(0, Math.ceil((Date.parse(row.created_at) + DNS_MOVE_PENDING_DAYS * DAY - now) / DAY));
  return {
    zone: row.zone,
    state: "pending",
    nameServers: ns,
    next: `At the registrar of ${row.zone} (where it was bought), replace its nameservers with ${ns.join(" and ")}. Cloudflare sees the change within minutes to a day; the domain keeps working meanwhile (its records were copied). Not done within ${left} days: the move is dropped.`
  };
}

/** Our TXT proof for taking over another company's pending move */
async function takeoverProof(zone: string, companyId: string): Promise<boolean> {
  const name = `_firmkit.${zone}`;
  const r = await doh(name, "TXT");
  const want = `firmkit-dns=${companyId}`.toLowerCase();
  return !!r?.answers.some((a) => a.name === name && a.type === TYPE_NO.TXT && a.data.replace(/"\s*"/g, "").replace(/"/g, "").trim().toLowerCase() === want);
}

/** setupDomain firmkitDns: start (or show) the move of a domain's DNS. */
export async function startDnsMove(env: Env, companyId: string, input: unknown, opts: { actor?: string } = {}): Promise<Out> {
  if (!registrarConfigured(env)) return { ok: false, error: "Firmkit DNS isn't available yet.", status: 503 };
  const z = cleanZone(input);
  if ("error" in z) return { ok: false, error: "Give the domain itself, like example.com.", status: 400 };
  const zone = z.zone;
  const reg = await env.DB.prepare(`SELECT company_id FROM domain_registration WHERE domain = ? AND state = 'registered' AND sandbox = 0 LIMIT 1`).bind(zone).first<{ company_id: string }>();
  if (reg) return reg.company_id === companyId ? { ok: true, zone, state: "active", note: `${zone} was bought here: its DNS is at Firmkit already.` } : { ok: false, error: `${zone} belongs to another company.`, status: 409 };
  const owned = await env.DB.prepare(`SELECT company_id, source FROM owned_zone WHERE zone = ?`).bind(zone).first<{ company_id: string; source: string }>();
  const existing = await getDnsMove(env.DB, zone);
  if (owned && owned.company_id !== companyId) return { ok: false, error: `${zone} belongs to another company.`, status: 409 };
  if (owned && (!existing || existing.state === "active")) return { ok: true, ...(existing ? dnsMoveView(existing) : { zone, state: "active", note: `${zone}'s DNS is at Firmkit already.` }) };

  if (existing && existing.company_id === companyId) {
    // Asked again: Cloudflare checks the nameservers now
    if (existing.state === "pending") await activationCheck(env, existing.zone_id).catch(() => null);
    return { ok: true, ...dnsMoveView(existing) };
  }

  // Zones made in our Cloudflare account (shared): paid companies 10x (paid-limits.ts)
  const paid = await isPaidCompany(env.DB, companyId);
  const perDay = paidCeiling(DNS_MOVES_PER_DAY, paid);
  const eligible = await env.DB.prepare(`SELECT 1 AS ok WHERE ${eligibleSql(env)}`).bind(null, companyId).first();
  if (!eligible) return { ok: false, error: "Your own domain is available for active companies on the Company plan.", status: 403 };

  if (existing) {
    // Another company's: only pending, only with the TXT proof
    if (existing.state === "active") return { ok: false, error: `${zone} belongs to another company.`, status: 409 };
    if (!(await takeoverProof(zone, companyId)))
      return {
        ok: false,
        error: `Another company already started moving ${zone}'s DNS here. If the domain is yours: add a TXT record _firmkit.${zone} with the value firmkit-dns=${companyId} at its current DNS provider, then ask again.`,
        status: 409
      };
    if (!(await reserveDailyLimit(env.DB, `dnsmove:${companyId}`, perDay))) return { ok: false, error: `That's ${perDay} DNS moves today, the most a day. Try again tomorrow (UTC).${paid ? "" : payLifts(null, false, true)}`, status: 429 };
    const now = new Date().toISOString();
    const r = await env.DB.prepare(`UPDATE dns_move SET company_id = ?, created_by = ?, created_at = ?, checked_at = NULL WHERE zone = ? AND company_id = ? AND state = 'pending'`)
      .bind(companyId, opts.actor || null, now, zone, existing.company_id)
      .run();
    if (!r.meta.changes) return { ok: false, error: "Another change is in progress. Please try again.", status: 409 };
    console.log("dns move taken over with the TXT proof");
    return { ok: true, takenOver: true, ...dnsMoveView((await getDnsMove(env.DB, zone))!) };
  }

  const found = await findRegistrarZone(env, zone);
  if (!found.ok) return { ok: false, error: `Cloudflare: ${found.error}`, status: 502 };
  if (found.zone) return { ok: false, error: `${zone} already has a DNS zone in our Cloudflare account. Ask support to attach it.`, status: 409 };
  if (!(await reserveDailyLimit(env.DB, `dnsmove:${companyId}`, perDay))) return { ok: false, error: `That's ${perDay} DNS moves today, the most a day. Try again tomorrow (UTC).${paid ? "" : payLifts(null, false, true)}`, status: 429 };

  const made = await createZone(env, zone);
  if (!made.ok || !made.result?.id) return { ok: false, error: `Cloudflare didn't make the zone: ${made.error?.message || made.status}`, status: 502 };
  const zoneId = made.result.id;
  const nameServers = (made.result.name_servers || []).map(host).filter((n) => NAME.test(n)).slice(0, 4);
  const now = new Date().toISOString();
  try {
    const r = await env.DB.prepare(
      `INSERT INTO dns_move (zone, company_id, zone_id, name_servers, state, created_by, created_at)
       SELECT ?1, ?2, ?3, ?4, 'pending', ?5, ?6 WHERE ${eligibleSql(env)}`
    )
      .bind(zone, companyId, zoneId, JSON.stringify(nameServers), opts.actor || null, now)
      .run();
    if (!r.meta.changes) throw new Error("not eligible");
  } catch (e) {
    await deleteZone(env, zoneId).catch(() => null);
    if (/UNIQUE|constraint/i.test(String(e))) return { ok: false, error: "Another change is in progress. Please try again.", status: 409 };
    if (String(e).includes("not eligible")) return { ok: false, error: "Your own domain is available for active companies on the Company plan.", status: 403 };
    throw e;
  }

  // The records public DNS shows, into the new zone (it is pending: nothing
  // is served from it yet). The addresses connected here first.
  const { results: hosts } = await env.DB.prepare(`SELECT hostname FROM custom_domain WHERE hostname = ?1 OR hostname LIKE ?2`).bind(zone, `%.${zone}`).all<{ hostname: string }>();
  const scan = await scanPublicDns(zone, (hosts || []).map((h) => h.hostname));
  const have = await listDns(env, zoneId);
  const haveKeys = new Set((have.ok ? have.result || [] : []).map(keyOf));
  const add = scan.records.filter((r) => !haveKeys.has(keyOf(r)));
  const { added, failed } = await addRecords(env, zoneId, add);
  await env.DB.prepare(`UPDATE dns_move SET copied = ? WHERE zone = ?`).bind(JSON.stringify(added), zone).run();
  const row = (await getDnsMove(env.DB, zone))!;
  return {
    ok: true,
    ...dnsMoveView(row),
    copied: added,
    ...(failed.length ? { notCopied: failed } : {}),
    ...(scan.unreachable ? { warning: `${scan.unreachable} DNS lookups didn't answer: check the list before switching.` } : {}),
    check: `Only the records public DNS shows for usual names were copied (${added.length}). Before switching, compare with the records at the current DNS provider: anything else (other subdomains, SRV, CAA) must be added after the move.`
  };
}

/** The cron (every 15 minutes): pending zones that turned active become
 *  the company's; pending ones of a deleted company or older than 14 days
 *  are dropped; active ones whose nameservers left again stop being the
 *  company's (checked about daily). A few each run. */
export async function dnsMoveTick(env: Env, now = Date.now()): Promise<void> {
  if (!registrarConfigured(env)) return;
  const iso = new Date(now).toISOString();
  const { results: pending } = await env.DB.prepare(
    `SELECT m.*, (SELECT 1 FROM "company" k WHERE k.id = m.company_id) AS has_company FROM dns_move m
     WHERE m.state = 'pending' ORDER BY m.checked_at IS NOT NULL, m.checked_at LIMIT 20`
  )
    .all<DnsMoveRow & { has_company: number | null }>()
    .catch((e) => {
      if (/no such table/i.test(String(e))) return { results: [] as (DnsMoveRow & { has_company: number | null })[] };
      throw e;
    });
  for (const row of pending || []) {
    const z = await getZone(env, row.zone_id);
    if (!z.ok && z.status !== 404) continue; // Cloudflare unreachable: next run
    const status = z.ok ? z.result?.status : "deleted";
    if (status === "active" && row.has_company) {
      await env.DB.batch([
        env.DB.prepare(`UPDATE dns_move SET state = 'active', activated_at = ?1, checked_at = ?1 WHERE zone = ?2 AND state = 'pending'`).bind(iso, row.zone),
        env.DB.prepare(`INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES (?1, ?2, 'registrar', ?3, 'dns-move', ?4) ON CONFLICT(zone) DO NOTHING`).bind(
          row.zone,
          row.company_id,
          row.zone_id,
          iso
        )
      ]);
      console.log("dns move active");
      continue;
    }
    const expired = now - Date.parse(row.created_at) > DNS_MOVE_PENDING_DAYS * DAY;
    if (status === "deleted" || !row.has_company || expired) {
      if (status !== "deleted" && status !== "active") {
        const d = await deleteZone(env, row.zone_id);
        if (!d.ok && d.status !== 404) continue;
      }
      await env.DB.prepare(`DELETE FROM dns_move WHERE zone = ? AND state = 'pending'`).bind(row.zone).run();
      console.log("dns move dropped", status === "deleted" ? "zone gone" : !row.has_company ? "company gone" : "expired");
      continue;
    }
    await env.DB.prepare(`UPDATE dns_move SET checked_at = ? WHERE zone = ?`).bind(iso, row.zone).run();
  }
  // Active ones, about daily: nameservers moved away (Cloudflare: moved), or the zone gone
  const { results: active } = await env.DB.prepare(
    `SELECT * FROM dns_move WHERE state = 'active' AND (checked_at IS NULL OR checked_at < ?) ORDER BY checked_at LIMIT 10`
  )
    .bind(new Date(now - DAY).toISOString())
    .all<DnsMoveRow>()
    .catch(() => ({ results: [] as DnsMoveRow[] }));
  for (const row of active || []) {
    const z = await getZone(env, row.zone_id);
    if (!z.ok && z.status !== 404) continue;
    const status = z.ok ? z.result?.status : "deleted";
    if (status === "moved" || status === "deleted") {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM owned_zone WHERE zone = ? AND company_id = ? AND source = 'dns-move'`).bind(row.zone, row.company_id),
        env.DB.prepare(`DELETE FROM dns_move WHERE zone = ?`).bind(row.zone)
      ]);
      console.log("dns move ended: the nameservers left");
      continue;
    }
    await env.DB.prepare(`UPDATE dns_move SET checked_at = ? WHERE zone = ?`).bind(iso, row.zone).run();
  }
}
