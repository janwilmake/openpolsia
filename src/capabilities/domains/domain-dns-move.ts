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
//      (domain-catchall.ts) works on it, and the email records the old host
//      left (its DMARC, its SPF) are put right (mail-dns.ts). A move pending for 14 days, or of a
//      company deleted since, is dropped and its zone deleted, unless the
//      domain's nameservers point at it already (never deleted then: the
//      domain would stop resolving; a deleted company's is logged for an
//      admin). An active zone whose nameservers moved away again, or whose
//      company was deleted, stops being the company's (the zone stays).
// The proof is the activation itself; until then the company owns nothing.
// One move per domain: another company takes a pending move over only with
// a TXT record _firmkit.<zone> = "firmkit-dns=<its company id>" at the
// domain's current DNS (so nobody can hold a domain they don't control).
// Refused: a domain registered here, a zone already in our accounts, DNSSEC
// on (a DS record: the domain would stop resolving), and records that are
// Cloudflare's own addresses (the old DNS is proxied by another Cloudflare
// account: the origin behind it can't be seen, so it can't be copied); a
// name that shows our fallback's addresses (flattened to it) is copied as a
// CNAME to it, never as those addresses (Error 1000 in our zone). Any
// company may (COMPANY_EXISTS_SQL); 3 moves per company a day (paid: 10x).
// DNS answers are untrusted text from the internet: checked by shape, only
// ever written as records of the zone being made.
import type { Env } from "../../platform/types";
import { reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { alertOwner } from "../../platform/owner-alert";
import { brandOf } from "../../platform/brand";
import { sendPlatformEmail } from "../email/mail";
import { isPaidCompany, paidCeiling, payLifts } from "../../platform/paid-limits";
import { LISTED_AFTER_MS } from "../hosting/host-lookup";
import { COMPANY_EXISTS_SQL, NO_SUCH_COMPANY } from "./domains";
import { cleanZone } from "./domain-catchall";
import { CNAME_TARGET, isCloudflareIp } from "./domain-guide";
import { addRecords, keyOf, type CopyRecord } from "./domain-admin";
import { activationCheck, createZone, deleteZone, findRegistrarZone, getZone, listDns, registrarConfigured } from "./registrar";
import { applyMailDns, knownRegisteredAt } from "../email/mail-dns";

const DAY = 86_400_000;
export const DNS_MOVES_PER_DAY = 3;
export const DNS_MOVE_PENDING_DAYS = 14;

export interface DnsMoveRow {
  zone: string;
  company_id: string;
  zone_id: string;
  name_servers: string;
  state: "pending" | "active" | "orphaned";
  copied: string | null;
  created_by: string | null;
  created_at: string;
  checked_at: string | null;
  activated_at: string | null;
  /** The first look that found the domain's nameservers elsewhere (expiry) */
  ns_away_at: string | null;
  reminded_at: string | null;
}

const esc = (v: string) => String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** The names looked up in public DNS, below the zone ("" is the zone
 *  itself), with the types asked. A CNAME answer stands for the name. */
type Asked = "A" | "AAAA" | "CNAME" | "MX" | "TXT";
const SCAN: [string, Asked[]][] = [
  ["", ["A", "AAAA", "MX", "TXT"]],
  ["www", ["A", "AAAA"]],
  ...["smtp", "imap", "pop", "webmail", "autodiscover", "autoconfig", "ftp", "blog", "shop", "app", "api", "docs", "status", "links", "go"].map((n): [string, Asked[]] => [n, ["A", "AAAA"]]),
  // Mail subdomains (Mailgun, SendGrid, ...): their MX and SPF too
  ...["mail", "email", "mg", "em"].map((n): [string, Asked[]] => [n, ["A", "AAAA", "MX", "TXT"]]),
  ["_dmarc", ["TXT"]],
  ["_mta-sts", ["TXT"]],
  ["_smtp._tls", ["TXT"]],
  ["_github-pages-challenge", ["TXT"]],
  ["send", ["MX", "TXT"]],
  ["bounce", ["A", "MX", "TXT"]],
  ...["google", "selector1", "selector2", "k1", "k2", "k3", "default", "s1", "s2", "fm1", "fm2", "fm3", "mail", "dkim", "resend", "protonmail", "protonmail2", "protonmail3", "mandrill", "zoho", "sig1", "smtp", "mxvault"].map(
    (s): [string, Asked[]] => [`${s}._domainkey`, ["TXT"]]
  )
];
const TYPE_NO = { A: 1, NS: 2, CNAME: 5, MX: 15, TXT: 16, AAAA: 28, DS: 43 } as const;

interface Answer {
  name: string;
  type: number;
  data: string;
}

/** One DNS question over DNS-over-HTTPS, answers whole (domain-dns.ts's
 *  doh() shortens them for the guide; a 2048-bit DKIM key is longer).
 *  null when the resolver can't be reached or answers with an error. */
export async function dohFull(name: string, type: keyof typeof TYPE_NO): Promise<{ status: number; answers: Answer[] } | null> {
  try {
    const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, { headers: { accept: "application/dns-json" } });
    if (!res.ok) return null;
    const j = (await res.json()) as { Status?: number; Answer?: { name?: unknown; type?: unknown; data?: unknown }[] };
    const status = typeof j.Status === "number" ? j.Status : 2;
    if (status !== 0 && status !== 3) return null; // SERVFAIL and the like: not an answer
    return {
      status,
      answers: (j.Answer || [])
        .filter((a) => typeof a.name === "string" && typeof a.type === "number" && typeof a.data === "string")
        .slice(0, 50)
        .map((a) => ({ name: host(a.name as string), type: a.type as number, data: String(a.data).slice(0, 4096) }))
    };
  } catch {
    return null;
  }
}

/** A TXT answer as one value: its quoted strings ("v=DKIM1; ... " "rest")
 *  joined, escapes taken away; an unquoted answer as it is */
export function txtValue(data: string): string {
  const s = data.trim();
  const parts = s.match(/"((?:[^"\\]|\\.)*)"/g);
  if (!parts || !s.startsWith('"')) return s;
  return parts.map((p) => p.slice(1, -1).replace(/\\(\d{3})/g, (_, d) => String.fromCharCode(Number(d))).replace(/\\(.)/g, "$1")).join("");
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IPV6 = /^[0-9a-f:.]{2,45}$/i;
const NAME = /^(?=.{1,253}$)([a-z0-9_]([a-z0-9_-]{0,62})?\.)*[a-z0-9_]([a-z0-9_-]{0,62})?$/i;
const host = (s: string) => s.trim().toLowerCase().replace(/\.$/, "");

/** One DNS answer as a record of the new zone, or null when its shape is wrong */
function recordOf(name: string, type: Asked, data: string): CopyRecord | null {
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
  // TXT: one value, the strings joined (Cloudflare splits it again; up to 2048 characters)
  const v = txtValue(data);
  return v.length && v.length <= 2048 ? { type, name, content: v, ttl: 1 } : null;
}

/** Why an answer isn't copied (the answer itself isn't repeated: untrusted) */
function whyNot(type: Asked, data: string): string {
  if (type === "TXT") return `${txtValue(data).length} characters, the most is 2048: add it by hand`;
  return "not a valid value";
}

/** What public DNS shows for the zone's usual names, the given extra
 *  hostnames and a "*" (a name nobody would use answering). */
export async function scanPublicDns(zone: string, extra: string[] = [], probe = crypto.randomUUID().slice(0, 12)): Promise<{ records: CopyRecord[]; unreachable: string[]; skipped: string[] }> {
  const out = new Map<string, CopyRecord>();
  const unreachable: string[] = [];
  /** Answers not copied, with why (too long, a value that isn't one) */
  const skipped: string[] = [];
  const names: [string, Asked[]][] = [
    ...SCAN.map(([n, t]): [string, typeof t] => [n ? `${n}.${zone}` : zone, t]),
    ...extra.filter((h) => h.endsWith(`.${zone}`)).map((h): [string, Asked[]] => [h, ["A", "AAAA"]])
  ];
  const seen = new Set<string>();
  const look = async (fqdn: string, as: string, types: Asked[]) => {
    for (const type of types) {
      const r = await dohFull(fqdn, type);
      if (!r) {
        unreachable.push(`${as} ${type}`);
        continue;
      }
      const cname = r.answers.find((a) => a.name === fqdn && a.type === TYPE_NO.CNAME);
      if (cname) {
        const rec = recordOf(as, "CNAME", cname.data);
        if (rec) out.set(keyOf(rec), rec);
        else skipped.push(`${as} CNAME: ${whyNot("CNAME", cname.data)}`);
        return; // a CNAME is the name's only record
      }
      for (const a of r.answers.filter((x) => x.name === fqdn && x.type === TYPE_NO[type])) {
        const rec = recordOf(as, type, a.data);
        if (rec) out.set(keyOf(rec), rec);
        else skipped.push(`${as} ${type}: ${whyNot(type, a.data)}`);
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
  return { records: [...out.values()], unreachable, skipped };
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
  const r = await dohFull(name, "TXT");
  const want = `firmkit-dns=${companyId}`.toLowerCase();
  return !!r?.answers.some((a) => a.name === name && a.type === TYPE_NO.TXT && txtValue(a.data).trim().toLowerCase() === want);
}

/** Whether the domain's nameservers (public DNS) are the zone's: true, false,
 *  or null when DNS didn't answer */
async function nsPointAtUs(row: DnsMoveRow): Promise<boolean | null> {
  const r = await dohFull(row.zone, "NS");
  if (!r) return null;
  const ours = new Set(nsOf(row));
  return r.answers.some((a) => a.type === TYPE_NO.NS && ours.has(host(a.data)));
}

/** Our fallback's own addresses (Cloudflare's), as public DNS shows them */
async function fallbackAddresses(): Promise<Set<string>> {
  const ours = new Set<string>();
  for (const t of ["A", "AAAA"] as const) for (const a of (await dohFull(CNAME_TARGET, t))?.answers || []) if (a.type === TYPE_NO[t]) ours.add(a.data.toLowerCase());
  return ours;
}

const isAddress = (r: CopyRecord) => r.type === "A" || r.type === "AAAA";

/** A/AAAA records that are Cloudflare's own addresses (not our fallback's):
 *  another Cloudflare account proxies them, the origin is hidden */
function cloudflareProxied(records: CopyRecord[], ours: Set<string>): string[] {
  return [...new Set(records.filter((r) => isAddress(r) && isCloudflareIp(r.content) && !ours.has(r.content.toLowerCase())).map((r) => r.name))];
}

/** A name that shows only our fallback's addresses (a flattened CNAME or
 *  an ALIAS to it at the current DNS) becomes a CNAME to it: copied as
 *  A/AAAA records, Cloudflare's addresses in a Cloudflare zone answer
 *  Error 1000 ("DNS points to prohibited IP") and the address's custom
 *  hostname can't see that it points at us. Not below the zone when the name
 *  has other records (MX, TXT: a CNAME can't stand next to them; the zone
 *  itself can, Cloudflare flattens it). */
export function pointAtFallback(zone: string, records: CopyRecord[], ours: Set<string>): CopyRecord[] {
  const isOurs = (r: CopyRecord) => isAddress(r) && ours.has(r.content.toLowerCase());
  const names = [...new Set(records.filter(isOurs).map((r) => r.name))].filter((name) => {
    const rest = records.filter((r) => r.name === name && !isOurs(r));
    return !rest.some(isAddress) && !rest.some((r) => r.type === "CNAME") && (name === zone || !rest.length);
  });
  if (!names.length) return records;
  return [...records.filter((r) => !(names.includes(r.name) && isOurs(r))), ...names.map((name): CopyRecord => ({ type: "CNAME", name, content: CNAME_TARGET, ttl: 1, proxied: false }))];
}

/** How far back a moved zone's addresses are set at activation: past the
 *  hourly recheck (LIVE_RECHECK_MS in domain-setup.ts), well inside the 6
 *  hours an active row is trusted. */
const MOVE_RECHECK_BACK_MS = 61 * 60_000;
/** An address that stops being served within this long of its domain's DNS
 *  moving here is the move's doing: the admins hear about it. */
const MOVE_LAPSE_WINDOW_MS = 2 * DAY;

/** An address found not served: when its domain's DNS moved here within
 *  MOVE_LAPSE_WINDOW_MS, the admins get one email (a day) to look. */
export async function alertIfMovedLapse(env: Env, hostname: string, status: string): Promise<void> {
  try {
    const m = await env.DB.prepare(
      `SELECT zone, company_id FROM dns_move WHERE state = 'active' AND activated_at > ?1 AND (?2 = zone OR ?2 LIKE '%.' || zone) LIMIT 1`
    )
      .bind(new Date(Date.now() - MOVE_LAPSE_WINDOW_MS).toISOString(), hostname)
      .first<{ zone: string; company_id: string }>();
    if (!m) return;
    if (!(await reserveDailyLimit(env.DB, `move-lapse:${hostname}`, 1))) return;
    console.log("address not served after a dns move", status);
    await alertOwner(
      env,
      null,
      `${hostname} stopped working after its DNS moved here`,
      `<p>${esc(hostname)} (company ${esc(m.company_id)}) is not served by Cloudflare (${esc(status)}) since ${esc(m.zone)}'s DNS moved to Firmkit DNS. Compare its records with your AI (domainStatus records) and the domain page's steps.</p>`
    );
  } catch (e) {
    console.log("moved lapse alert failed", String(e).slice(0, 120));
  }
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

  // Its company was deleted: an admin gives it to a company (zone-grant)
  if (existing?.state === "orphaned") return { ok: false, error: `${zone}'s DNS is here already, without a company. Ask support to attach it.`, status: 409 };
  if (existing && existing.company_id === companyId) {
    // Asked again: Cloudflare checks the nameservers now
    if (existing.state === "pending") await activationCheck(env, existing.zone_id).catch(() => null);
    return { ok: true, ...dnsMoveView(existing) };
  }

  // Zones made in our Cloudflare account (shared): paid companies 10x (paid-limits.ts)
  const paid = await isPaidCompany(env.DB, companyId);
  const perDay = paidCeiling(DNS_MOVES_PER_DAY, paid);
  const exists = await env.DB.prepare(`SELECT 1 AS ok WHERE ${COMPANY_EXISTS_SQL}`).bind(null, companyId).first();
  if (!exists) return { ok: false, error: NO_SUCH_COMPANY, status: 403 };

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
    const r = await env.DB.prepare(`UPDATE dns_move SET company_id = ?, created_by = ?, created_at = ?, checked_at = NULL, ns_away_at = NULL, reminded_at = NULL WHERE zone = ? AND company_id = ? AND state = 'pending'`)
      .bind(companyId, opts.actor || null, now, zone, existing.company_id)
      .run();
    if (!r.meta.changes) return { ok: false, error: "Another change is in progress. Please try again.", status: 409 };
    console.log("dns move taken over with the TXT proof");
    return { ok: true, takenOver: true, ...dnsMoveView((await getDnsMove(env.DB, zone))!) };
  }

  const found = await findRegistrarZone(env, zone);
  if (!found.ok) return { ok: false, error: `Cloudflare: ${found.error}`, status: 502 };
  if (found.zone) return { ok: false, error: `${zone} already has a DNS zone in our Cloudflare account. Ask support to attach it.`, status: 409 };

  // DNSSEC on: a DS record at the parent would make the moved zone fail to resolve
  const ds = await dohFull(zone, "DS");
  if (!ds) return { ok: false, error: `DNS didn't answer for ${zone}. Try again in a minute.`, status: 503 };
  if (ds.answers.some((a) => a.type === TYPE_NO.DS))
    return { ok: false, error: `${zone} has DNSSEC on. Turn DNSSEC off at your registrar first, wait a day, then ask again (it can be turned on again here after the move).`, status: 409 };
  // What public DNS shows (the addresses connected here first), before anything is made
  const { results: hosts } = await env.DB.prepare(`SELECT hostname FROM custom_domain WHERE hostname = ?1 OR hostname LIKE ?2`).bind(zone, `%.${zone}`).all<{ hostname: string }>();
  const scan = await scanPublicDns(zone, (hosts || []).map((h) => h.hostname));
  const ours = scan.records.some((r) => isAddress(r) && isCloudflareIp(r.content)) ? await fallbackAddresses() : new Set<string>();
  const proxied = cloudflareProxied(scan.records, ours);
  if (proxied.length)
    return {
      ok: false,
      error: `${proxied.slice(0, 5).join(", ")} ${proxied.length === 1 ? "is" : "are"} proxied by Cloudflare at the current DNS: the real addresses behind ${proxied.length === 1 ? "it" : "them"} can't be seen, so they can't be copied. Set ${proxied.length === 1 ? "that record" : "those records"} to DNS only at the current DNS first (or tell us the origin's address), then ask again.`,
      status: 409
    };
  if (!(await reserveDailyLimit(env.DB, `dnsmove:${companyId}`, perDay))) return { ok: false, error: `That's ${perDay} DNS moves today, the most a day. Try again tomorrow (UTC).${paid ? "" : payLifts(null, false, true)}`, status: 429 };

  const made = await createZone(env, zone);
  if (!made.ok || !made.result?.id) return { ok: false, error: `Cloudflare didn't make the zone: ${made.error?.message || made.status}`, status: 502 };
  const zoneId = made.result.id;
  const nameServers = (made.result.name_servers || []).map(host).filter((n) => NAME.test(n)).slice(0, 4);
  const now = new Date().toISOString();
  try {
    const r = await env.DB.prepare(
      `INSERT INTO dns_move (zone, company_id, zone_id, name_servers, state, created_by, created_at)
       SELECT ?1, ?2, ?3, ?4, 'pending', ?5, ?6 WHERE ${COMPANY_EXISTS_SQL}`
    )
      .bind(zone, companyId, zoneId, JSON.stringify(nameServers), opts.actor || null, now)
      .run();
    if (!r.meta.changes) throw new Error("no such company");
  } catch (e) {
    await deleteZone(env, zoneId).catch(() => null);
    if (/UNIQUE|constraint/i.test(String(e))) return { ok: false, error: "Another change is in progress. Please try again.", status: 409 };
    if (String(e).includes("no such company")) return { ok: false, error: NO_SUCH_COMPANY, status: 403 };
    throw e;
  }

  // The records public DNS shows, into the new zone (it is pending: nothing
  // is served from it yet)
  const have = await listDns(env, zoneId);
  const haveKeys = new Set((have.ok ? have.result || [] : []).map(keyOf));
  const add = pointAtFallback(zone, scan.records, ours).filter((r) => !haveKeys.has(keyOf(r)));
  const { added, failed } = await addRecords(env, zoneId, add);
  await env.DB.prepare(`UPDATE dns_move SET copied = ? WHERE zone = ?`).bind(JSON.stringify(added), zone).run();
  // When it was registered, looked up once: its mail waits out a new domain's first day
  await knownRegisteredAt(env.DB, zone, true).catch(() => null);
  const row = (await getDnsMove(env.DB, zone))!;
  return {
    ok: true,
    ...dnsMoveView(row),
    copied: added,
    ...(failed.length || scan.skipped.length ? { notCopied: [...scan.skipped, ...failed] } : {}),
    ...(scan.unreachable.length ? { warning: `These DNS lookups didn't answer, so nothing was copied for them: ${scan.unreachable.slice(0, 20).join(", ")}${scan.unreachable.length > 20 ? ", ..." : ""}. Check them at the current DNS before switching.`, notLookedUp: scan.unreachable } : {}),
    check: `Only the records public DNS shows for usual names were copied (${added.length}). Before switching, compare with the records at the current DNS provider: anything else (other subdomains, SRV, CAA) can be added by your AI (setupDomain addRecord) before or after the move.`
  };
}

/** Two "not pointing at us" looks at least this far apart before a zone is
 *  deleted: public resolvers keep the old nameservers for 24 to 48 hours */
export const NS_AWAY_MS = 48 * 3_600_000;
/** The founder is reminded once, this many days after the start */
export const DNS_MOVE_REMIND_DAYS = 12;

type TickRow = DnsMoveRow & { has_company: number | null };

/** The founder (the company's owner), once, about day 12: the move ends at
 *  day 14 unless the nameservers are set */
async function remindFounder(env: Env, row: TickRow, now: number): Promise<void> {
  const claimed = await env.DB.prepare(`UPDATE dns_move SET reminded_at = ? WHERE zone = ? AND reminded_at IS NULL`).bind(new Date(now).toISOString(), row.zone).run();
  if (!claimed.meta.changes) return;
  // Already pointing at us (Cloudflare will see it): no email, a check now
  if ((await nsPointAtUs(row)) === true) {
    await activationCheck(env, row.zone_id).catch(() => null);
    return;
  }
  const u = await env.DB.prepare(`SELECT u.email, u.brand FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`)
    .bind(row.company_id)
    .first<{ email: string | null; brand: string | null }>();
  if (!u?.email || !env.RESEND_API_KEY || !(await reserveDailyCap(env.DB, "domain_email"))) return;
  const brand = brandOf(u.brand);
  const ns = nsOf(row);
  const ends = new Date(Date.parse(row.created_at) + DNS_MOVE_PENDING_DAYS * DAY).toISOString().slice(0, 10);
  const lines = [
    `You started moving the DNS of ${row.zone} here on ${row.created_at.slice(0, 10)}. Its nameservers don't point at us yet.`,
    "",
    `To finish: at the registrar of ${row.zone} (where you bought it), replace its nameservers with:`,
    ...ns.map((n) => `  ${n}`),
    "",
    `If they aren't changed by ${ends}, the move is cancelled. Nothing changes for the domain then: it keeps the DNS it has now.`,
    "If you changed them already, there is nothing to do: it can take up to 48 hours to show, and the move waits for it.",
    "",
    `Your AI can check it for you (domainSteps ${row.zone}).`
  ];
  await sendPlatformEmail(
    env.RESEND_API_KEY,
    { to: u.email, subject: `${row.zone}: set the nameservers by ${ends}`, text: ["Hi,", "", ...lines, "", brand.name].join("\n"), brand },
    `dns-move-reminder:${row.zone}:${row.created_at}`
  ).catch(() => false);
}

/** Admins, about a zone left without a company (the move's row stays as
 *  'orphaned', shown by opadmin.sh catchalls; zone-grant gives it back) */
async function orphan(env: Env, row: TickRow, why: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM owned_zone WHERE zone = ? AND company_id = ? AND source = 'dns-move'`).bind(row.zone, row.company_id),
    env.DB.prepare(`UPDATE dns_move SET state = 'orphaned', checked_at = ? WHERE zone = ? AND company_id = ?`).bind(new Date().toISOString(), row.zone, row.company_id)
  ]);
  console.log("dns move orphaned", row.zone_id);
  await alertOwner(
    env,
    null,
    `Firmkit DNS: ${row.zone} has no company`,
    `<p>The DNS move of ${esc(row.zone)} (zone ${esc(row.zone_id)}) belonged to company ${esc(row.company_id)}, which was deleted. ${esc(why)}</p>` +
      `<p>The zone is kept: the domain may resolve through it. Give it to a company with <code>opadmin.sh zone-grant ${esc(row.zone)} &lt;company&gt;</code>, or delete the zone in the registrar account once its nameservers point elsewhere.</p>`
  );
}

/** A pending zone that may be deleted (its time is up, or its company is
 *  gone): only after two looks at least 48 hours apart found the domain's
 *  nameservers elsewhere. Returns whether it was deleted. */
async function dropIfAway(env: Env, row: TickRow, now: number): Promise<"deleted" | "kept" | "pointing"> {
  const iso = new Date(now).toISOString();
  const pointing = await nsPointAtUs(row);
  if (pointing === null) {
    await env.DB.prepare(`UPDATE dns_move SET checked_at = ? WHERE zone = ?`).bind(iso, row.zone).run();
    return "kept";
  }
  if (pointing) {
    await activationCheck(env, row.zone_id).catch(() => null);
    await env.DB.prepare(`UPDATE dns_move SET checked_at = ?, ns_away_at = NULL WHERE zone = ?`).bind(iso, row.zone).run();
    return "pointing";
  }
  if (!row.ns_away_at) {
    // The first look: Cloudflare checks too (the founder may have just switched)
    await activationCheck(env, row.zone_id).catch(() => null);
    await env.DB.prepare(`UPDATE dns_move SET checked_at = ?, ns_away_at = ? WHERE zone = ?`).bind(iso, iso, row.zone).run();
    return "kept";
  }
  if (now - Date.parse(row.ns_away_at) < NS_AWAY_MS) {
    await env.DB.prepare(`UPDATE dns_move SET checked_at = ? WHERE zone = ?`).bind(iso, row.zone).run();
    return "kept";
  }
  const d = await deleteZone(env, row.zone_id);
  if (!d.ok && d.status !== 404) return "kept";
  await env.DB.prepare(`DELETE FROM dns_move WHERE zone = ? AND state = 'pending'`).bind(row.zone).run();
  return "deleted";
}

/** The cron (every 15 minutes):
 *  - pending zones that turned active become the company's;
 *  - about day 12, the founder is reminded once;
 *  - from day 14, or once the company is gone, a pending zone is deleted
 *    only after two looks 48 hours apart found the nameservers elsewhere
 *    (pointing at us: Cloudflare is asked to check, and it is kept);
 *  - a zone whose company is gone and that the domain uses (active, or its
 *    nameservers point at it) is kept as 'orphaned' and admins are told;
 *  - active ones whose nameservers left again stop being the company's
 *    (checked about daily). A few each run. */
export async function dnsMoveTick(env: Env, now = Date.now()): Promise<void> {
  if (!registrarConfigured(env)) return;
  const iso = new Date(now).toISOString();
  const { results: pending } = await env.DB.prepare(
    `SELECT m.*, (SELECT 1 FROM "company" k WHERE k.id = m.company_id) AS has_company FROM dns_move m
     WHERE m.state = 'pending' ORDER BY m.checked_at IS NOT NULL, m.checked_at LIMIT 20`
  )
    .all<TickRow>()
    .catch((e) => {
      if (/no such table/i.test(String(e))) return { results: [] as TickRow[] };
      throw e;
    });
  for (const row of pending || []) {
    const z = await getZone(env, row.zone_id);
    if (!z.ok && z.status !== 404) continue; // Cloudflare unreachable: next run
    const status = z.ok ? z.result?.status : "deleted";
    if (status === "deleted") {
      await env.DB.prepare(`DELETE FROM dns_move WHERE zone = ? AND state = 'pending'`).bind(row.zone).run();
      console.log("dns move dropped: zone gone");
      continue;
    }
    if (status === "active" && !row.has_company) {
      await orphan(env, row, "Its zone turned active after that: the domain resolves through it.");
      continue;
    }
    if (status === "active") {
      await env.DB.batch([
        env.DB.prepare(`UPDATE dns_move SET state = 'active', activated_at = ?1, checked_at = ?1, ns_away_at = NULL WHERE zone = ?2 AND state = 'pending'`).bind(iso, row.zone),
        env.DB.prepare(`INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES (?1, ?2, 'registrar', ?3, 'dns-move', ?4) ON CONFLICT(zone) DO NOTHING`).bind(
          row.zone,
          row.company_id,
          row.zone_id,
          iso
        ),
        // Its addresses' provider is ours now (the old one's steps no longer apply: the bare domain can point here)
        env.DB.prepare(`UPDATE custom_domain SET provider = 'cloudflare' WHERE company_id = ?1 AND (zone = ?2 OR hostname = ?2 OR hostname LIKE '%.' || ?2)`).bind(row.company_id, row.zone)
      ]);
      // Its addresses are read again at Cloudflare within the next cron run
      // (recheckLiveDomains, recheckLiveAliases): one the move broke is
      // seen (and alertIfMovedLapse tells the admins) within minutes, not an
      // hour. An hour back keeps them trusted as active (ACTIVE_TRUSTED_MS).
      // Not a domain that changed in the last minute: it may be new at its
      // company (LISTED_AFTER_MS); it is read again after its hour.
      const due = new Date(now - MOVE_RECHECK_BACK_MS).toISOString();
      const settled = new Date(now - LISTED_AFTER_MS).toISOString();
      for (const table of ["custom_domain", "domain_alias"] as const)
        await env.DB.prepare(`UPDATE ${table} SET updated_at = ?1 WHERE (hostname = ?2 OR hostname LIKE '%.' || ?2) AND active_at IS NOT NULL AND updated_at > ?1 AND updated_at <= ?3`)
          .bind(due, row.zone, table === "custom_domain" ? settled : iso)
          .run();
      // Email the company sends from this domain: the previous host's
      // DMARC and SPF are put right now (mail-dns.ts), not at the daily run
      const mail = await env.DB.prepare(`SELECT 1 AS x FROM mail_domain WHERE company_id = ? AND domain = ? AND status != 'failed' LIMIT 1`).bind(row.company_id, row.zone).first().catch(() => null);
      if (mail) await applyMailDns(env, row.company_id, row.zone, { now });
      console.log("dns move active");
      continue;
    }
    const age = now - Date.parse(row.created_at);
    if (!row.has_company) {
      const r = await dropIfAway(env, row, now);
      if (r === "pointing") await orphan(env, row, "The domain's nameservers point at its zone already.");
      else if (r === "deleted") console.log("dns move dropped: company gone");
      continue;
    }
    if (age > DNS_MOVE_PENDING_DAYS * DAY) {
      if ((await dropIfAway(env, row, now)) === "deleted") console.log("dns move dropped: expired");
      continue;
    }
    if (age > DNS_MOVE_REMIND_DAYS * DAY && !row.reminded_at) await remindFounder(env, row, now);
    await env.DB.prepare(`UPDATE dns_move SET checked_at = ? WHERE zone = ?`).bind(iso, row.zone).run();
  }
  // Active ones, about daily: nameservers moved away (Cloudflare: moved), or the zone gone; the company gone at once
  const { results: active } = await env.DB.prepare(
    `SELECT m.*, (SELECT 1 FROM "company" k WHERE k.id = m.company_id) AS has_company FROM dns_move m
     WHERE m.state = 'active' AND (m.checked_at IS NULL OR m.checked_at < ? OR NOT EXISTS (SELECT 1 FROM "company" k WHERE k.id = m.company_id))
     ORDER BY m.checked_at LIMIT 10`
  )
    .bind(new Date(now - DAY).toISOString())
    .all<TickRow>()
    .catch(() => ({ results: [] as TickRow[] }));
  for (const row of active || []) {
    if (!row.has_company) {
      await orphan(env, row, "The zone is active: the domain resolves through it.");
      continue;
    }
    const z = await getZone(env, row.zone_id);
    if (!z.ok && z.status !== 404) continue;
    const status = z.ok ? z.result?.status : "deleted";
    if (status === "moved" || status === "deleted") {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM owned_zone WHERE zone = ? AND company_id = ? AND source = 'dns-move'`).bind(row.zone, row.company_id),
        // (moved to another company meanwhile: asked again there)
        env.DB.prepare(`DELETE FROM dns_move WHERE zone = ? AND company_id = ?`).bind(row.zone, row.company_id)
      ]);
      console.log("dns move ended: the nameservers left");
      continue;
    }
    await env.DB.prepare(`UPDATE dns_move SET checked_at = ? WHERE zone = ?`).bind(iso, row.zone).run();
  }
}
