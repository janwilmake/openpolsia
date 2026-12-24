// Live DNS for the domain guide (see domain-guide.ts), over DNS-over-HTTPS:
// which zone a hostname belongs to, its nameservers (the provider), and what
// the website address and the bare domain point to now. Answers are
// untrusted text from the internet: they are only compared and shown
// (escaped), never followed.

import { CNAME_TARGET, detectProvider, isCloudflareIp, reachesUs, type DnsSnapshot, type NameDns, type ProviderKey } from "./domain-guide";

const RESOLVERS = {
  cf: "https://cloudflare-dns.com/dns-query",
  google: "https://dns.google/resolve",
} as const;

const TYPES = { A: 1, NS: 2, CNAME: 5, SOA: 6, MX: 15, TXT: 16, AAAA: 28 } as const;

interface DohAnswer {
  name: string;
  type: number;
  data: string;
  /** Seconds, when the resolver gave it */
  ttl?: number;
}
interface DohResult {
  status: number;
  ad: boolean;
  answers: DohAnswer[];
}

const clean = (s: string) => String(s || "").trim().toLowerCase().replace(/\.$/, "");

/** A domain registered this recently is on Spamhaus's Zero Reputation
 *  Domain list (ZRD: first seen in the last 24 hours), and spam filters
 *  that use it (SpamAssassin's URIBL_ZRD, Fastmail: +6, spam alone) send an
 *  email that names it to Spam, as a link or as plain text: its own email
 *  too (From, links). Bought here: domain_registration says when; else
 *  registeredAt (RDAP). */
export const NEW_DOMAIN_QUIET_MS = 26 * 3600_000;

/** When a domain was registered (ISO), from its registry's RDAP (rdap.org
 *  finds it), or null: no answer within 5 seconds, or none given. Only
 *  the domain's name is sent; the answer is only read for one date. */
export async function registeredAt(domain: string): Promise<string | null> {
  try {
    const res = await fetch(`https://rdap.org/domain/${encodeURIComponent(clean(domain))}`, { headers: { accept: "application/rdap+json" }, signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return null;
    const j = (await res.json()) as { events?: { eventAction?: unknown; eventDate?: unknown }[] };
    const at = (j.events || []).find((e) => e?.eventAction === "registration")?.eventDate;
    return typeof at === "string" && Number.isFinite(Date.parse(at)) ? new Date(Date.parse(at)).toISOString() : null;
  } catch {
    return null;
  }
}

/** One DNS question. null when the resolver can't be reached (or not
 *  within timeoutMs). */
export async function doh(name: string, type: keyof typeof TYPES, resolver: keyof typeof RESOLVERS = "cf", o: { timeoutMs?: number } = {}): Promise<DohResult | null> {
  try {
    const res = await fetch(`${RESOLVERS[resolver]}?name=${encodeURIComponent(name)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      ...(o.timeoutMs ? { signal: AbortSignal.timeout(o.timeoutMs) } : {}),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { Status?: number; AD?: boolean; Answer?: { name?: string; type?: number; data?: string; TTL?: number }[] };
    return {
      status: typeof j.Status === "number" ? j.Status : 2,
      ad: !!j.AD,
      answers: (j.Answer || [])
        .filter((a) => typeof a.name === "string" && typeof a.type === "number" && typeof a.data === "string")
        .slice(0, 50)
        .map((a) => ({ name: clean(a.name!), type: a.type!, data: String(a.data).slice(0, 300), ...(typeof a.TTL === "number" ? { ttl: a.TTL } : {}) })),
    };
  } catch (e) {
    console.log("doh lookup failed", type, String(e).slice(0, 80));
    return null;
  }
}

/** Public suffixes with two labels that are common for small businesses;
 *  DNS decides the rest. Not tldts: this file is in the part every server
 *  starts with (company-do.ts through mail-record.ts), and tldts would put
 *  the whole Public Suffix List there (check:app-part refuses it). */
const TWO_LABEL_SUFFIXES = new Set(
  (
    "co.uk org.uk me.uk ltd.uk plc.uk ac.uk gov.uk net.uk com.au net.au org.au co.nz org.nz net.nz co.za org.za " +
    "com.br net.br org.br com.mx org.mx com.ar com.co com.tr com.cn net.cn org.cn com.hk com.sg com.my co.jp ne.jp or.jp " +
    "co.kr co.in net.in org.in co.id co.il com.pl com.es com.pt co.at or.at com.ua com.ng com.ph com.pe com.vn com.tw co.th " +
    "com.eg com.sa com.pk co.ke"
  ).split(" ")
);

/** Our best guess of the registrable domain (example.com, example.co.uk). */
export function guessZone(hostname: string): string {
  const labels = hostname.split(".");
  if (labels.length <= 2) return hostname;
  const last2 = labels.slice(-2).join(".");
  return TWO_LABEL_SUFFIXES.has(last2) ? labels.slice(-3).join(".") : last2;
}

/** A safe-looking DNS name (from a resolver answer). */
function isDnsName(s: string): boolean {
  return s.length <= 253 && /^[a-z0-9_]([a-z0-9_-]{0,62})(\.[a-z0-9_]([a-z0-9_-]{0,62}))*$/.test(s);
}

/** The zone (where the records live) and its nameservers. */
export async function findZone(hostname: string): Promise<{ zone: string; found: boolean; nameservers: string[] }> {
  const guess = guessZone(hostname);
  const labels = hostname.split(".");
  const minLabels = guess.split(".").length;
  for (let i = 0; labels.length - i >= minLabels; i++) {
    const candidate = labels.slice(i).join(".");
    const r = await doh(candidate, "NS");
    if (!r) continue;
    const ns = r.answers.filter((a) => a.type === TYPES.NS && a.name === candidate).map((a) => clean(a.data)).filter(isDnsName);
    if (ns.length) return { zone: candidate, found: true, nameservers: ns.slice(0, 8) };
    if (candidate === guess && r.status === 3) return { zone: guess, found: false, nameservers: [] };
  }
  return { zone: guess, found: false, nameservers: [] };
}

async function nameDns(name: string, resolver: keyof typeof RESOLVERS = "cf"): Promise<NameDns> {
  const [a, aaaa] = await Promise.all([doh(name, "A", resolver), doh(name, "AAAA", resolver)]);
  const cname = [a, aaaa].flatMap((r) => r?.answers || []).find((x) => x.type === TYPES.CNAME && x.name === name);
  const ips = (r: DohResult | null, t: number) =>
    [...new Set((r?.answers || []).filter((x) => x.type === t).map((x) => clean(x.data)))].filter((x) => /^[0-9a-f:.]{2,45}$/.test(x)).slice(0, 8);
  const target = cname ? clean(cname.data) : null;
  return {
    cname: target && isDnsName(target) ? target : null,
    a: ips(a, TYPES.A),
    aaaa: ips(aaaa, TYPES.AAAA),
    servfail: a?.status === 2 && aaaa?.status === 2,
    dnssec: !!a?.ad,
  };
}

const empty = (n: NameDns) => !n.cname && !n.a.length && !n.aaaa.length;

let oursCache: { at: number; a: string[]; aaaa: string[] } | null = null;

/** The addresses of our CNAME target (a flattened CNAME or ALIAS gives these). */
async function ourAddresses(): Promise<{ a: string[]; aaaa: string[] }> {
  if (oursCache && Date.now() - oursCache.at < 5 * 60_000) return oursCache;
  const n = await nameDns(CNAME_TARGET);
  if (n.a.length || n.aaaa.length) oursCache = { at: Date.now(), a: n.a, aaaa: n.aaaa };
  return { a: n.a, aaaa: n.aaaa };
}

/** `name` reaches us now (a CNAME to our target, or flattened / ALIAS to our
 *  addresses). Asks Cloudflare's resolver, then Google's. */
export async function pointsToUs(name: string): Promise<boolean> {
  const ours = await ourAddresses();
  for (const r of ["cf", "google"] as const) {
    if (reachesUs(await nameDns(name, r), ours)) return true;
  }
  return false;
}

/** What public DNS says of `name`: us (pointsToUs), proxy (only Cloudflare's
 *  own addresses: domain-reach.ts looks further), or not us. */
export async function dnsReach(name: string): Promise<"us" | "proxy" | null> {
  if (await pointsToUs(name)) return "us";
  const n = await nameDns(name);
  const all = [...n.a, ...n.aaaa];
  return !n.cname && all.length > 0 && all.every(isCloudflareIp) ? "proxy" : null;
}

/** `name` is a CNAME to our target itself (what "*" and the names under it
 *  need: addresses that happen to be Cloudflare's, like ours, don't count).
 *  Asks Cloudflare's resolver, then Google's. */
export async function cnamesToUs(name: string): Promise<boolean> {
  for (const r of ["cf", "google"] as const) {
    if ((await nameDns(name, r)).cname === CNAME_TARGET) return true;
  }
  return false;
}

/** `name` serves something that isn't us now: an A, AAAA or CNAME record
 *  that doesn't reach us (a site live elsewhere: move without downtime,
 *  domain-move.ts). Asks Cloudflare's resolver, then Google's when the
 *  first answer is empty. */
export async function servedElsewhere(name: string): Promise<boolean> {
  const ours = await ourAddresses();
  let n = await nameDns(name);
  if (empty(n) && !n.servfail) n = await nameDns(name, "google");
  return !empty(n) && !reachesUs(n, ours);
}

/** The CNAME target at `name` itself (lowercase, no final dot), or null.
 *  Asks Cloudflare's resolver, then Google's. */
export async function cnameAt(name: string): Promise<string | null> {
  for (const r of ["cf", "google"] as const) {
    const a = (await doh(name, "CNAME", r))?.answers.find((x) => x.type === TYPES.CNAME && x.name === clean(name));
    if (a && isDnsName(clean(a.data))) return clean(a.data);
  }
  return null;
}

/** Values of the TXT records at `name` (quotes and splits removed). */
export async function txtValues(name: string, resolver: keyof typeof RESOLVERS = "cf"): Promise<string[]> {
  const r = await doh(name, "TXT", resolver);
  return (r?.answers || [])
    .filter((a) => a.type === TYPES.TXT)
    .map((a) => a.data.trim().replace(/"\s+"/g, "").replace(/^"|"$/g, "").trim());
}

/** The MX hosts of `name` (lowercase, no final dot; "." for a null MX), e.g. for "does this
 *  domain have email already?". null when DNS gave no clear answer. */
export async function mxHosts(name: string, resolver: keyof typeof RESOLVERS = "cf"): Promise<string[] | null> {
  const r = await doh(name, "MX", resolver);
  // Only a clear answer (found, or no such name) counts
  if (!r || (r.status !== 0 && r.status !== 3)) return null;
  // A null MX (RFC 7505, "0 ."): the domain takes no mail; kept as "."
  return r.answers
    .filter((a) => a.type === TYPES.MX && a.name === clean(name))
    .map((a) => {
      const host = a.data.split(/\s+/).pop() || "";
      return host === "." ? "." : clean(host);
    })
    .filter(Boolean);
}

/** True when one of the TXT records at `name` is exactly `value`. Asks
 *  Cloudflare's resolver, then Google's (a second chance when one still has
 *  an old "nothing here" answer cached). */
export async function hasTxt(name: string, value: string): Promise<boolean> {
  for (const r of ["cf", "google"] as const) {
    if ((await txtValues(name, r)).includes(value)) return true;
  }
  return false;
}

/** Everything the diagnosis needs, for the website address and (optionally)
 *  the bare domain. About 8 to 12 DNS questions. */
export async function dnsSnapshot(opts: {
  hostname: string;
  apexHostname?: string | null;
  txt?: { name: string; value: string } | null;
  apexTxt?: { name: string; value: string } | null;
  /** The zone, when already known */
  zone?: string | null;
}): Promise<DnsSnapshot & { provider: ProviderKey }> {
  const z = await findZone(opts.zone || opts.hostname);
  const [host, apex, ours, txtFound, apexTxtFound, nsGoogle] = await Promise.all([
    nameDns(opts.hostname),
    opts.apexHostname ? nameDns(opts.apexHostname) : Promise.resolve(null),
    ourAddresses(),
    opts.txt ? hasTxt(opts.txt.name, opts.txt.value) : Promise.resolve(null),
    opts.apexTxt ? hasTxt(opts.apexTxt.name, opts.apexTxt.value) : Promise.resolve(null),
    z.found ? doh(z.zone, "NS", "google") : Promise.resolve(null),
  ]);
  // Nothing at the name: maybe Cloudflare's resolver still remembers "no
  // record" (ask Google), or the full domain was typed in the Name field
  let hostDns = host;
  let doubled: NameDns | null = null;
  if (empty(host) && !host.servfail) {
    const g = await nameDns(opts.hostname, "google");
    if (!empty(g)) hostDns = g;
    else if (z.found && opts.hostname !== z.zone) doubled = await nameDns(opts.hostname + "." + z.zone);
  }
  const googleNs = (nsGoogle?.answers || []).filter((a) => a.type === TYPES.NS && a.name === z.zone).map((a) => clean(a.data));
  const nsChanging =
    z.found && googleNs.length > 0 && detectProvider(googleNs) !== detectProvider(z.nameservers);
  return {
    zone: z.zone,
    zoneFound: z.found,
    nameservers: z.nameservers,
    nsChanging,
    host: hostDns,
    doubled,
    apex,
    ours,
    txtFound,
    apexTxtFound,
    provider: detectProvider(z.nameservers),
  };
}
