// A domain as the internet sees it right now, for the steps (domain-progress.ts)
// and domainStatus probe: each address of the company's domain (the bare
// domain, www, any other address on it, and "*" through a random name),
// observed now, so the founder's AI never guesses.
//
// Per address:
// - DNS: what Cloudflare's and Google's public resolvers answer (DoH, with
//   the TTL), and, in a zone of ours (bought, moved or granted here), the
//   record the zone itself holds: Cloudflare's API is its authoritative
//   source. Our record there and an old one in public answers: the change
//   is still in caches (up to the TTL), not a wrong record. Workers can't
//   ask another provider's nameservers (no UDP), so in a founder's own zone
//   that side says so instead of guessing.
// - The certificate: Cloudflare's custom hostname, read now (status, SSL
//   status, its validation errors).
// - HTTPS: GET with redirect "manual", up to 5 hops, each status and
//   Location; the exact error when it fails. A hostname of our own
//   Cloudflare for SaaS zone can't be fetched from this worker (Cloudflare
//   answers 522, domain-reach.ts): then the certificate's word counts.
// An address is done only when this saw it work; otherwise waiting or a
// problem, with the precise reason and when to look again (retryAfter).
//
// Safety: only addresses of the company's own rows (never a hostname from
// the caller), every lookup and fetch with a 5 s timeout, the whole probe
// within a budget, and one answer per company and domain for 30 s (the
// steps view polls every 30 s). Answers are untrusted text from the
// internet: compared and shown, never followed beyond the 5 hops.
//
// judgeAddress is pure (scripts/domain-progress-test.ts).
import type { Env } from "../../platform/types";
import { hostBlockReason } from "../../platform/net-guard";
import { CNAME_TARGET, isCloudflareIp } from "./domain-guide";
import { getCustomHostname } from "./domains";
import { edgeAccount, edgeCall, edgeZone, zoneOwner, type DnsRec } from "./domain-catchall";
import type { AddressState } from "./domain-progress";

export interface DnsAnswer {
  cname: string | null;
  a: string[];
  aaaa: string[];
  /** Seconds the answer may still be cached */
  ttl: number | null;
  servfail: boolean;
}

export interface Hop {
  url: string;
  status: number;
  location?: string;
}

export interface AddressProbe {
  hostname: string;
  state: "done" | "waiting" | "problem";
  /** What it is now, in a few words */
  todo: string;
  dns: {
    verdict: "here" | "cache" | "proxied" | "none" | "wrong" | "unknown";
    cloudflare: DnsAnswer | null;
    google: DnsAnswer | null;
    /** Our zone's own record(s) at the name; null: not our zone */
    zone: string[] | null;
  };
  certificate: { state: "active" | "pending" | "failed" | "unknown"; status?: string; errors?: string[] };
  https: { ok: boolean; hops: Hop[]; error?: string; ourNetwork?: boolean } | null;
  /** Seconds until a look again is worth it */
  retryAfter?: number;
  checkedAt: string;
}

const show = (n: DnsAnswer | null) => (!n ? "no answer" : n.cname ? `CNAME ${n.cname}` : [...n.a, ...n.aaaa].slice(0, 3).join(", ") || "nothing");
const reachesUs = (n: DnsAnswer | null, ours: { a: string[]; aaaa: string[] }) =>
  !!n && (n.cname === CNAME_TARGET || n.a.some((x) => ours.a.includes(x)) || n.aaaa.some((x) => ours.aaaa.includes(x)));
const onlyCloudflare = (n: DnsAnswer | null) => !!n && !n.cname && [...n.a, ...n.aaaa].length > 0 && [...n.a, ...n.aaaa].every(isCloudflareIp);
const CERT_FAILED = new Set(["validation_timed_out", "issuance_timed_out", "deployment_timed_out", "expired", "deleted"]);

/** One address, from what was observed. */
export function judgeAddress(o: {
  hostname: string;
  cloudflare: DnsAnswer | null;
  google: DnsAnswer | null;
  zone: string[] | null;
  ours: { a: string[]; aaaa: string[] };
  cf: { status?: string; ssl?: string; errors?: string[] } | null;
  https: AddressProbe["https"];
  startedAt?: string | null;
  now: number;
  /** "*" through a random name: no certificate of its own to read */
  anyName?: boolean;
  /** Cloudflare was asked for its certificate (the address has one there) */
  cfAsked?: boolean;
}): AddressProbe {
  const checkedAt = new Date(o.now).toISOString();
  const pub = [o.cloudflare, o.google];
  const zoneToUs = o.zone ? o.zone.some((r) => r.toLowerCase().replace(/\.$/, "") === `cname ${CNAME_TARGET}`) : null;
  const verdict: AddressProbe["dns"]["verdict"] = pub.some((n) => reachesUs(n, o.ours))
    ? "here"
    : zoneToUs && pub.some((n) => n && !n.servfail)
      ? "cache"
      : pub.some(onlyCloudflare)
        ? "proxied"
        : pub.every((n) => !n)
          ? "unknown"
          : pub.every((n) => !n || (!n.cname && !n.a.length && !n.aaaa.length))
            ? "none"
            : "wrong";
  const ttl = Math.max(0, ...pub.map((n) => n?.ttl ?? 0));
  const errors = (o.cf?.errors || []).filter(Boolean).slice(0, 3);
  const certificate: AddressProbe["certificate"] = !o.cf
    ? { state: "unknown" }
    : o.cf.status === "active" && o.cf.ssl === "active"
      ? { state: "active", status: "active" }
      : o.cf.ssl && CERT_FAILED.has(o.cf.ssl)
        ? { state: "failed", status: o.cf.ssl, ...(errors.length ? { errors } : {}) }
        : { state: "pending", ...(o.cf.ssl ? { status: o.cf.ssl } : {}), ...(errors.length ? { errors } : {}) };
  const started = o.startedAt && Date.parse(o.startedAt) ? `, started ${new Date(Date.parse(o.startedAt)).toISOString().slice(11, 16)} UTC` : "";
  const dns = { verdict, cloudflare: o.cloudflare, google: o.google, zone: o.zone };
  const base = { hostname: o.hostname, dns, certificate, https: o.https, checkedAt };
  const last = o.https?.hops[o.https.hops.length - 1];

  if (certificate.state === "failed") return { ...base, state: "problem", todo: `certificate failed (${certificate.status!.replace(/_/g, " ")})${errors[0] ? `: ${errors[0]}` : ""}` };
  if (verdict === "wrong") return { ...base, state: "problem", todo: `DNS points to ${show(o.cloudflare ?? o.google)}, not here${o.zone ? ` (the zone has ${o.zone.join(", ") || "no record"})` : ""}`, retryAfter: 300 };
  if (verdict === "cache") return { ...base, state: "waiting", todo: `DNS changed; public resolvers still show ${show(o.cloudflare ?? o.google)} (cached up to ${ttl} s)`, retryAfter: Math.min(Math.max(ttl, 30), 3600) };
  if (verdict === "none") return { ...base, state: "waiting", todo: `no DNS record yet${o.zone ? "" : " (at the domain's provider)"}`, retryAfter: 120 };
  if (certificate.state === "pending") return { ...base, state: "waiting", todo: `certificate being issued (usually 1–5 min)${started}${errors[0] ? `: ${errors[0]}` : ""}`, retryAfter: 60 };
  if (o.https?.error && !o.https.ourNetwork) return { ...base, state: certificate.state === "active" ? "problem" : "waiting", todo: `HTTPS fails: ${o.https.error}`, retryAfter: 60 };
  if (last && last.status >= 400 && !o.https?.ourNetwork) return { ...base, state: "problem", todo: `HTTPS answers ${last.status}`, retryAfter: 60 };
  if (certificate.state === "active" && (verdict === "here" || verdict === "proxied")) {
    const how = !o.https || o.https.ourNetwork ? "live (Cloudflare: certificate active)" : o.https.hops.length > 1 ? `live: ${o.https.hops[0].status} to ${o.https.hops[o.https.hops.length - 1].url}` : `live: HTTPS ${last?.status}`;
    return { ...base, state: "done", todo: how };
  }
  // Without a certificate of ours to read ("*" through a random name): what HTTPS showed
  if (certificate.state === "unknown" && verdict === "here" && o.https?.ok) return { ...base, state: "done", todo: `live: HTTPS ${last?.status}` };
  // "*": a random name that points here and that Cloudflare answers for as ours (522 from this worker) is routed here
  if (o.anyName && certificate.state === "unknown" && (verdict === "here" || verdict === "proxied") && o.https?.ourNetwork) return { ...base, state: "done", todo: "live (any name answers on our network)" };
  // Our own network's 522 without Cloudflare's status (its API didn't answer): not seen either way
  if (certificate.state === "unknown" && o.https?.ourNetwork) return { ...base, state: "waiting", todo: o.cfAsked ? "Cloudflare's status couldn't be read just now" : "no certificate requested yet", retryAfter: 60 };
  return { ...base, state: "waiting", todo: verdict === "unknown" ? "DNS couldn't be read just now" : "not confirmed yet", retryAfter: 60 };
}

/** An address of the steps as the probe saw it now (mcp-dashboard stepsOf). A probe that saw
 *  nothing (DNS unreadable, no certificate to read) leaves the stored state. */
export function observedState(h: AddressState, p: AddressProbe | undefined): AddressState {
  if (!p || (p.dns.verdict === "unknown" && p.certificate.state === "unknown")) return h;
  // Our own hostnames answer 522 from this worker: without Cloudflare's status (its API failed just now) the stored state stands
  if (p.certificate.state === "unknown" && p.https?.ourNetwork) return h;
  // DNS not (yet) pointing here, an old record included, stays a DNS matter: at the founder's provider it is theirs to change
  const kind: AddressState["kind"] =
    p.state === "done"
      ? "live"
      : p.dns.verdict === "wrong" || p.dns.verdict === "none"
        ? "dns"
        : p.state === "problem"
          ? "failed"
          : p.certificate.state === "pending" && (p.dns.verdict === "here" || p.dns.verdict === "proxied")
            ? "certificate"
            : "dns";
  return { hostname: h.hostname, state: p.state, kind, todo: p.todo, ...(h.since ? { since: h.since } : {}), checkedAt: p.checkedAt, ...(p.retryAfter ? { retryAfter: p.retryAfter } : {}) };
}

// ---------- Looking ----------

const TIMEOUT_MS = 5000;
const BUDGET_MS = 15_000;
const CACHE_MS = 30_000;
const TYPES = { A: 1, CNAME: 5, AAAA: 28 } as const;
const RESOLVERS = { cloudflare: "https://cloudflare-dns.com/dns-query", google: "https://dns.google/resolve" } as const;
const clean = (s: string) => String(s || "").trim().toLowerCase().replace(/\.$/, "");

async function ask(name: string, type: "A" | "AAAA", resolver: keyof typeof RESOLVERS) {
  const res = await fetch(`${RESOLVERS[resolver]}?name=${encodeURIComponent(name)}&type=${type}`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) return null;
  return (await res.json()) as { Status?: number; Answer?: { name?: string; type?: number; data?: string; TTL?: number }[] };
}

async function lookup(name: string, resolver: keyof typeof RESOLVERS): Promise<DnsAnswer | null> {
  try {
    const [a, aaaa] = await Promise.all([ask(name, "A", resolver), ask(name, "AAAA", resolver)]);
    if (!a && !aaaa) return null;
    const all = [...(a?.Answer || []), ...(aaaa?.Answer || [])].filter((x) => typeof x.data === "string" && typeof x.type === "number").slice(0, 50);
    const cname = all.find((x) => x.type === TYPES.CNAME && clean(x.name || "") === name);
    const ips = (t: number) => [...new Set(all.filter((x) => x.type === t).map((x) => clean(x.data!)))].filter((x) => /^[0-9a-f:.]{2,45}$/.test(x)).slice(0, 8);
    const ttls = all.map((x) => x.TTL).filter((x): x is number => typeof x === "number");
    return { cname: cname ? clean(cname.data!).slice(0, 253) : null, a: ips(TYPES.A), aaaa: ips(TYPES.AAAA), ttl: ttls.length ? Math.max(...ttls) : null, servfail: a?.Status === 2 && aaaa?.Status === 2 };
  } catch {
    return null;
  }
}

/** GET https://host/ without following, up to 5 hops. */
async function fetchHops(hostname: string): Promise<NonNullable<AddressProbe["https"]>> {
  const hops: Hop[] = [];
  let url = `https://${hostname}/`;
  try {
    for (let i = 0; i < 5; i++) {
      const u = new URL(url);
      if ((u.protocol !== "https:" && u.protocol !== "http:") || hostBlockReason(u.hostname)) return { ok: false, hops, error: `won't follow to ${u.hostname}` };
      const res = await fetch(url, { redirect: "manual", headers: { "user-agent": "Firmkit domain check" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      await res.body?.cancel().catch(() => {});
      const location = res.headers.get("location") || undefined;
      hops.push({ url, status: res.status, ...(location ? { location: location.slice(0, 300) } : {}) });
      // Our own Cloudflare for SaaS zone, from this worker (domain-reach.ts)
      if (i === 0 && res.status === 522) return { ok: false, hops, ourNetwork: true };
      if (res.status >= 300 && res.status < 400 && location) {
        url = new URL(location, url).toString();
        continue;
      }
      return { ok: res.status < 400, hops };
    }
    return { ok: false, hops, error: "more than 5 redirects" };
  } catch (e) {
    const m = String((e as Error)?.message || e);
    return { ok: false, hops, error: /timeout|abort/i.test(m) ? "no answer within 5 s" : m.slice(0, 160) };
  }
}

let ourCache: { at: number; a: string[]; aaaa: string[] } | null = null;
async function ourAddresses() {
  if (ourCache && Date.now() - ourCache.at < 5 * 60_000) return ourCache;
  const n = await lookup(CNAME_TARGET, "cloudflare");
  const out = { at: Date.now(), a: n?.a ?? [], aaaa: n?.aaaa ?? [] };
  if (out.a.length || out.aaaa.length) ourCache = out;
  return out;
}

/** The records our zone holds at each name ("CNAME target"), or null when
 *  the zone isn't this company's here. */
async function zoneRecords(env: Env, companyId: string, zone: string, names: string[]): Promise<Map<string, string[]> | null> {
  const owner = await zoneOwner(env.DB, zone).catch(() => null);
  if (!owner || owner.companyId !== companyId) return null;
  const acct = edgeAccount(env, owner.account);
  if (!acct) return null;
  let zoneId = owner.zoneId;
  if (!zoneId) {
    const z = await edgeZone(owner.account, acct, zone);
    if (!z.ok || !z.result) return null;
    zoneId = z.result.id;
  }
  const out = new Map<string, string[]>();
  await Promise.all(
    names.map(async (n) => {
      const r = await edgeCall<DnsRec[]>(owner.account, acct.token, "GET", `/zones/${encodeURIComponent(zoneId!)}/dns_records?name=${encodeURIComponent(n)}&per_page=20`);
      if (r.ok) out.set(n, (r.result || []).filter((x) => ["A", "AAAA", "CNAME"].includes(x.type)).map((x) => `${x.type} ${clean(x.content)}`));
    })
  );
  return out;
}

export interface ProbeRow {
  hostname: string;
  cf_id?: string | null;
  created_at?: string | null;
}

const cache = new Map<string, { at: number; probes: AddressProbe[] }>();

/** Each address of the company's domain, observed now (30 s cache).
 *  rows: the company's own rows on the zone (custom_domain and
 *  domain_alias); wildcard: "*" is set up on it. */
export async function probeDomain(env: Env, companyId: string, zone: string, rows: ProbeRow[], o: { wildcard?: Omit<ProbeRow, "hostname"> | null; now?: number } = {}): Promise<AddressProbe[]> {
  const anyName = `check-${crypto.randomUUID().slice(0, 8)}.${zone}`;
  const key = `${companyId}:${zone}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.probes;
  const list = [...rows.filter((r) => !hostBlockReason(r.hostname)).slice(0, 8), ...(o.wildcard ? [{ ...o.wildcard, hostname: anyName }] : [])];
  const work = (async () => {
    const [ours, inZone] = await Promise.all([ourAddresses(), zoneRecords(env, companyId, zone, list.map((r) => r.hostname)).catch(() => null)]);
    return Promise.all(
      list.map(async (r) => {
        const [cloudflare, google, cf, https] = await Promise.all([
          lookup(r.hostname, "cloudflare"),
          lookup(r.hostname, "google"),
          r.cf_id ? getCustomHostname(env, r.cf_id).catch(() => null) : Promise.resolve(null),
          fetchHops(r.hostname)
        ]);
        const h = cf && cf.ok ? cf.result : null;
        return judgeAddress({
          hostname: r.hostname,
          cloudflare,
          google,
          zone: inZone ? (inZone.get(r.hostname) ?? []) : null,
          ours,
          cf: h ? { status: h.status, ssl: h.ssl?.status, errors: [...(h.verification_errors || []), ...(h.ssl?.validation_errors || []).map((e) => e.message || "")] } : null,
          https,
          startedAt: r.created_at,
          now: o.now ?? Date.now(),
          ...(r.hostname === anyName ? { anyName: true } : {}),
          ...(r.cf_id ? { cfAsked: true } : {})
        });
      })
    );
  })();
  const probes = await Promise.race([work, new Promise<null>((r) => setTimeout(() => r(null), BUDGET_MS))]);
  if (!probes) return [];
  cache.set(key, { at: Date.now(), probes });
  if (cache.size > 200) cache.delete(cache.keys().next().value!);
  return probes;
}
