// Guided setup for a founder's own domain: which DNS provider hosts it (by
// its nameservers), the exact record to add there (with the field names that
// provider uses), what to do with the bare domain (example.com without www),
// and a plain-words diagnosis of what the live DNS shows ("we see / we
// need"). Pure functions: the DNS answers come from domain-dns.ts. Used by
// the dashboard card, the share page, the emails and the AI's checkDomain
// tool, so they all say the same thing.
//
// Everything that comes from DNS is untrusted text: callers escape it when
// they render it.

export const CNAME_TARGET = "fallback.openpolsia.com";

export type ProviderKey =
  | "cloudflare"
  | "godaddy"
  | "namecheap"
  | "ionos"
  | "squarespace"
  | "transip"
  | "hostinger"
  | "ovh"
  | "porkbun"
  | "route53"
  | "dnsimple"
  | "gandi"
  | "other";

export interface Provider {
  key: ProviderKey;
  /** Name as founders know it */
  name: string;
  /** The provider's own help page for adding a DNS record */
  helpUrl: string | null;
  /** Field labels in that provider's DNS editor */
  labels: { type: string; name: string; value: string };
  /** What to type in the Name field for the bare domain */
  apexName: string;
  /** The value needs a dot at the end there (else the provider appends the domain) */
  valueDot: boolean;
  /** How the bare domain can reach the website:
   *  flatten: a CNAME at the bare domain works (Cloudflare flattens it)
   *  alias: an ALIAS record (apexType says what the type is called there)
   *  forward: no ALIAS; the registrar forwards example.com to https://www.
   *  none: neither */
  apex: "flatten" | "alias" | "forward" | "none";
  /** Record type to pick for the bare domain (alias/flatten) */
  apexType?: string;
  /** Shown under the bare domain record */
  apexNote?: string;
  /** Forwarding keeps https (else visitors typing https://example.com get an error) */
  forwardHttps?: boolean;
  /** Where forwarding lives in that provider's menus */
  forwardHow?: string;
  /** Extra tips shown with the steps */
  tips: string[];
}

const P = (p: Provider) => p;

export const PROVIDERS: Record<ProviderKey, Provider> = {
  cloudflare: P({
    key: "cloudflare",
    name: "Cloudflare",
    helpUrl: "https://developers.cloudflare.com/dns/manage-dns-records/how-to/create-dns-records/",
    labels: { type: "Type", name: "Name", value: "Target" },
    apexName: "@",
    valueDot: false,
    apex: "flatten",
    apexType: "CNAME",
    tips: ['Set "Proxy status" to DNS only (a grey cloud, not orange).'],
  }),
  godaddy: P({
    key: "godaddy",
    name: "GoDaddy",
    helpUrl: "https://www.godaddy.com/help/add-a-cname-record-19236",
    labels: { type: "Type", name: "Name (Host)", value: "Value (Points to)" },
    apexName: "@",
    valueDot: false,
    apex: "forward",
    forwardHttps: true,
    forwardHow: 'In GoDaddy, open your domain, then "Forwarding" and "Add forwarding". Forward to https://{www}, type "Permanent (301)".',
    tips: ['GoDaddy often has a "www" record already (CNAME to @ or to a parked page). Edit that one instead of adding a second.'],
  }),
  namecheap: P({
    key: "namecheap",
    name: "Namecheap",
    helpUrl: "https://www.namecheap.com/support/knowledgebase/article.aspx/9646/2237/how-to-create-a-cname-record-for-your-domain/",
    labels: { type: "Type", name: "Host", value: "Value" },
    apexName: "@",
    valueDot: false,
    apex: "alias",
    apexType: "ALIAS Record",
    tips: ['In Namecheap: Domain List, "Manage", then "Advanced DNS". Pick type "CNAME Record", TTL Automatic.', 'Namecheap adds a "URL Redirect Record" for www on new domains. Delete it.'],
  }),
  ionos: P({
    key: "ionos",
    name: "IONOS",
    helpUrl: "https://www.ionos.com/help/domains/configuring-cname-records-for-subdomains/configuring-a-cname-record-for-a-subdomain/",
    labels: { type: "Type", name: "Host name", value: "Points to" },
    apexName: "@",
    valueDot: false,
    apex: "forward",
    forwardHttps: true,
    forwardHow: 'In IONOS, open your domain, then "Redirect" (or "Forward"). Forward to https://{www} as an HTTP redirect (301).',
    tips: ["IONOS may say an A or AAAA record for www already exists. Delete those first, then add the CNAME."],
  }),
  squarespace: P({
    key: "squarespace",
    name: "Squarespace Domains",
    helpUrl: "https://support.squarespace.com/hc/en-us/articles/360002101888-Adding-custom-DNS-records-to-your-Squarespace-managed-domain",
    labels: { type: "Type", name: "Host", value: "Data" },
    apexName: "@",
    valueDot: false,
    apex: "forward",
    forwardHttps: true,
    forwardHow: 'In Squarespace Domains, open your domain, then "DNS" and "Domain forwarding". Forward to https://{www} (permanent, 301), with SSL on.',
    tips: ['Remove the "Squarespace Defaults" records for www if they are there.'],
  }),
  transip: P({
    key: "transip",
    name: "TransIP",
    helpUrl: "https://www.transip.eu/knowledgebase/entry/155-dns-and-nameservers-explanation-and-setup/",
    labels: { type: "Type", name: "Name", value: "Value" },
    apexName: "@",
    valueDot: true,
    apex: "alias",
    apexType: "ALIAS",
    tips: ['Turn off "TransIP settings" for DNS first, or your record is replaced.'],
  }),
  hostinger: P({
    key: "hostinger",
    name: "Hostinger",
    helpUrl: "https://support.hostinger.com/en/articles/1583249-how-to-manage-dns-records",
    labels: { type: "Type", name: "Name", value: "Target" },
    apexName: "@",
    valueDot: false,
    apex: "alias",
    apexType: "CNAME",
    apexNote: "At @ Hostinger shows this as a CNAME ALIAS. That's right.",
    tips: ["Delete the A record for www that Hostinger adds by default."],
  }),
  ovh: P({
    key: "ovh",
    name: "OVHcloud",
    helpUrl: "https://help.ovhcloud.com/csm/en-dns-edit-dns-zone?id=kb_article_view&sysparm_article=KB0051684",
    labels: { type: "Type", name: "Sub-domain", value: "Target" },
    apexName: "(leave empty)",
    valueDot: true,
    apex: "forward",
    forwardHttps: false,
    forwardHow: 'In OVHcloud, open your domain, then "Redirection" and add one for the bare domain to https://{www} (visible, permanent).',
    tips: ["OVHcloud may already have a www record (A or CNAME). Delete it first."],
  }),
  porkbun: P({
    key: "porkbun",
    name: "Porkbun",
    helpUrl: "https://kb.porkbun.com/article/68-how-to-edit-dns-records",
    labels: { type: "Type", name: "Host", value: "Answer" },
    apexName: "(leave empty)",
    valueDot: false,
    apex: "alias",
    apexType: "ALIAS",
    forwardHttps: true,
    tips: ['Porkbun adds a parking record (ALIAS or CNAME to pixie.porkbun.com) for new domains. Delete it for the name you use.'],
  }),
  route53: P({
    key: "route53",
    name: "Amazon Route 53",
    helpUrl: "https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resource-record-sets-creating.html",
    labels: { type: "Record type", name: "Record name", value: "Value" },
    apexName: "(leave empty)",
    valueDot: false,
    apex: "none",
    tips: ['Leave "Alias" off: this is a normal CNAME record.'],
  }),
  dnsimple: P({
    key: "dnsimple",
    name: "DNSimple",
    helpUrl: "https://support.dnsimple.com/articles/manage-cname-record/",
    labels: { type: "Type", name: "Name", value: "Alias for" },
    apexName: "(leave empty)",
    valueDot: false,
    apex: "alias",
    apexType: "ALIAS",
    tips: [],
  }),
  gandi: P({
    key: "gandi",
    name: "Gandi",
    helpUrl: "https://docs.gandi.net/en/domain_names/common_operations/dns_records.html",
    labels: { type: "Type", name: "Name", value: "Hostname" },
    apexName: "@",
    valueDot: true,
    apex: "alias",
    apexType: "ALIAS",
    tips: ["Gandi adds a www record that points to its parking page. Delete it first."],
  }),
  other: P({
    key: "other",
    name: "your domain provider",
    helpUrl: null,
    labels: { type: "Type", name: "Name (or Host)", value: "Value (or Target, Points to)" },
    apexName: "@",
    valueDot: false,
    apex: "forward",
    forwardHttps: undefined,
    forwardHow: "Most providers have a forwarding (or redirect) setting for the bare domain. Forward it to https://{www}, permanent (301).",
    tips: ["Look for \"DNS\", \"DNS records\" or \"Zone editor\" at the company where you bought the domain."],
  }),
};

/** Which provider runs DNS for these nameservers (lowercase, no final dot). */
export function detectProvider(nameservers: string[]): ProviderKey {
  const ns = nameservers.map((n) => n.toLowerCase().replace(/\.$/, ""));
  const any = (re: RegExp) => ns.some((n) => re.test(n));
  if (any(/\.ns\.cloudflare\.com$/)) return "cloudflare";
  if (any(/(^|\.)domaincontrol\.com$/)) return "godaddy";
  if (any(/(^|\.)registrar-servers\.com$/)) return "namecheap";
  if (any(/(^|\.)ui-dns\.(com|de|org|biz|net|co\.uk|es|fr|it|mx|ca|at|eu|nl|pl)$/)) return "ionos";
  if (any(/(^|\.)squarespacedns\.com$/)) return "squarespace";
  if (any(/(^|\.)transip\.(net|nl|eu)$/)) return "transip";
  if (any(/(^|\.)dns-parking\.com$/)) return "hostinger";
  if (any(/(^|\.)(ovh\.net|anycast\.me)$/)) return "ovh";
  if (any(/^(curitiba|fortaleza|maceio|salvador)\.(ns\.)?porkbun\.com$/) || any(/\.ns\.porkbun\.com$/)) return "porkbun";
  if (any(/^ns-\d+\.awsdns-\d+\./)) return "route53";
  if (any(/(^|\.)dnsimple(-edge)?\.(com|net|org|info)$/)) return "dnsimple";
  if (any(/(^|\.)gandi\.net$/)) return "gandi";
  return "other";
}

// --- The records to add ---

export interface RecordRow {
  type: string;
  /** What to type in the Name field */
  name: string;
  /** What to type in the Value field */
  value: string;
  /** The full name it becomes (for the copy text) */
  fqdn: string;
  /** Short note shown under the row */
  note?: string;
}

/** The Name field for `hostname` in zone `zone` ("www", "shop", or the apex form). */
export function nameField(hostname: string, zone: string, p: Provider): string {
  if (hostname === zone) return p.apexName;
  if (hostname.endsWith("." + zone)) return hostname.slice(0, -(zone.length + 1));
  return hostname;
}

export function targetValue(p: Provider): string {
  return p.valueDot ? CNAME_TARGET + "." : CNAME_TARGET;
}

export interface Guide {
  hostname: string;
  zone: string;
  provider: { key: ProviderKey; name: string; helpUrl: string | null };
  labels: Provider["labels"];
  /** Records for the website address (CNAME, plus TXT when ownership proof is needed) */
  records: RecordRow[];
  tips: string[];
  /** The bare domain (only when the website address is www.<zone>) */
  apex: null | {
    hostname: string;
    mode: "flatten" | "alias" | "forward" | "none";
    records: RecordRow[];
    forwardHttps?: boolean;
    text: string;
  };
}

export function buildGuide(opts: {
  hostname: string;
  zone: string;
  provider: ProviderKey;
  txt?: { name: string; value: string } | null;
  apexTxt?: { name: string; value: string } | null;
}): Guide {
  const p = PROVIDERS[opts.provider] || PROVIDERS.other;
  const { hostname, zone } = opts;
  const records: RecordRow[] = [
    {
      type: "CNAME",
      name: nameField(hostname, zone, p),
      value: targetValue(p),
      fqdn: hostname,
      note: p.key === "cloudflare" ? "Proxy status: DNS only (grey cloud)." : undefined,
    },
  ];
  if (opts.txt) {
    records.push({
      type: "TXT",
      name: nameField(opts.txt.name, zone, p),
      value: opts.txt.value,
      fqdn: opts.txt.name,
      note: "Only needed once: this domain was used on OpenPolsia before, so we check that it's yours.",
    });
  }
  const tips = [
    `Type only "${records[0].name}" in the ${p.labels.name} field, not the full ${hostname}.`,
    `If there is already a record named "${records[0].name}" (an A, AAAA or CNAME record), delete it or change it. A name can have only one of these.`,
    ...p.tips,
    "Changes usually show up within minutes, sometimes up to an hour. We keep checking for you.",
  ];
  let apex: Guide["apex"] = null;
  if (hostname === "www." + zone) {
    const www = "https://" + hostname;
    if (p.apex === "flatten" || p.apex === "alias") {
      const rows: RecordRow[] = [
        {
          type: p.apexType || "ALIAS",
          name: p.apexName,
          value: targetValue(p),
          fqdn: zone,
          note: p.key === "cloudflare" ? "Proxy status: DNS only (grey cloud). Cloudflare makes this work at the bare domain." : p.apexNote,
        },
      ];
      if (opts.apexTxt) {
        rows.push({ type: "TXT", name: nameField(opts.apexTxt.name, zone, p), value: opts.apexTxt.value, fqdn: opts.apexTxt.name });
      }
      apex = {
        hostname: zone,
        mode: p.apex,
        records: rows,
        text:
          `Add this record too, so visitors who type ${zone} also arrive. We send them on to ${hostname}. ` +
          `Remove any A or AAAA record for the bare domain first (it points to an old website).` +
          (p.key === "gandi" ? " Gandi can't do this with DNSSEC turned on." : ""),
      };
    } else if (p.apex === "forward") {
      const how = (p.forwardHow || "").replace("{www}", hostname);
      const https =
        p.forwardHttps === false
          ? ` Note: ${p.name} forwarding works for http://${zone}, but not for https://${zone} (visitors who type that see an error). Most people type just ${zone}, which works.`
          : p.forwardHttps === undefined
            ? " Pick a forwarding option that supports https if there is one."
            : "";
      apex = {
        hostname: zone,
        mode: "forward",
        records: [],
        forwardHttps: p.forwardHttps,
        text: `${p.key === "other" ? "" : p.name + " can't point the bare domain to us directly, but it can forward it. "}${how} Then visitors who type ${zone} land on ${www}.${https}`,
      };
    } else {
      apex = {
        hostname: zone,
        mode: "none",
        records: [],
        text: `We can't serve the bare domain at ${p.name} yet, so visitors who type ${zone} without www won't arrive. Most providers let you forward it to ${www}: if yours does, set that up.`,
      };
    }
  }
  return { hostname, zone, provider: { key: p.key, name: p.name, helpUrl: p.helpUrl }, labels: p.labels, records, tips, apex };
}

/** The steps as plain text (copy button, share page, emails). */
export function guideText(g: Guide): string {
  const lines: string[] = [];
  lines.push(`Connect ${g.hostname} to its website`);
  lines.push("");
  lines.push(`1. Sign in at ${g.provider.key === "other" ? "the company where the domain is registered" : g.provider.name} and open the DNS settings (DNS records) of ${g.zone}.${g.provider.helpUrl ? " Help: " + g.provider.helpUrl : ""}`);
  lines.push(`2. Add ${g.records.length > 1 ? "these records" : "this record"}:`);
  for (const r of g.records) {
    lines.push(`   ${g.labels.type}: ${r.type}`);
    lines.push(`   ${g.labels.name}: ${r.name}`);
    lines.push(`   ${g.labels.value}: ${r.value}`);
    if (r.note) lines.push(`   (${r.note})`);
    lines.push("");
  }
  lines.push("Good to know:");
  for (const t of g.tips) lines.push("- " + t);
  if (g.apex) {
    lines.push("");
    lines.push(`3. The bare domain (${g.apex.hostname}, without www):`);
    lines.push("   " + g.apex.text);
    for (const r of g.apex.records) {
      lines.push(`   ${g.labels.type}: ${r.type}`);
      lines.push(`   ${g.labels.name}: ${r.name}`);
      lines.push(`   ${g.labels.value}: ${r.value}`);
      if (r.note) lines.push(`   (${r.note})`);
    }
  }
  return lines.join("\n");
}

// --- Diagnosis ---

/** What DNS shows for one name (see domain-dns.ts). */
export interface NameDns {
  /** CNAME target directly at this name (lowercase, no final dot) */
  cname: string | null;
  /** A / AAAA addresses this name resolves to (after any CNAME chain) */
  a: string[];
  aaaa: string[];
  /** The lookup failed (SERVFAIL): usually broken DNSSEC */
  servfail: boolean;
  /** The DNSSEC "authenticated data" flag on the answer */
  dnssec: boolean;
}

export interface DnsSnapshot {
  zone: string;
  /** The zone exists (has nameservers) */
  zoneFound: boolean;
  nameservers: string[];
  /** Nameservers seen by a second resolver differ (a change is spreading) */
  nsChanging: boolean;
  host: NameDns;
  /** The record typed with the full domain in the Name field (www.example.com.example.com) */
  doubled: NameDns | null;
  /** The bare domain, when it's part of the setup */
  apex: NameDns | null;
  /** Our own addresses (what fallback.openpolsia.com resolves to) */
  ours: { a: string[]; aaaa: string[] };
  /** TXT ownership record found (null: not needed) */
  txtFound: boolean | null;
  apexTxtFound: boolean | null;
}

export type Stage = "record" | "ssl" | "live";

export interface Check {
  ok: boolean;
  /** Short title ("www.example.com record") */
  title: string;
  weSee?: string;
  weNeed?: string;
  fix?: string;
}

export interface Diagnosis {
  stage: Stage;
  /** One line for the founder (and the AI) */
  summary: string;
  /** DNS for the website address is right */
  recordOk: boolean;
  checks: Check[];
  apex: null | { hostname: string; ok: boolean; check: Check };
}

const CF_V4 = [
  [0x68100000, 13], // 104.16.0.0/13
  [0xac400000, 13], // 172.64.0.0/13
  [0xbc726000, 20], // 188.114.96.0/20
  [0xa29e0000, 15], // 162.158.0.0/15
  [0x8d654000, 18], // 141.101.64.0/18
  [0x6ca2c000, 18], // 108.162.192.0/18
  [0xbe5df000, 20], // 190.93.240.0/20
  [0xc5eaf000, 22], // 197.234.240.0/22
  [0xc6298000, 17], // 198.41.128.0/17
  [0xadf53000, 20], // 173.245.48.0/20
  [0x6715f400, 22], // 103.21.244.0/22
  [0x6716c800, 22], // 103.22.200.0/22
  [0x671f0400, 22], // 103.31.4.0/22
  [0x83004800, 22], // 131.0.72.0/22
] as const;

export function isCloudflareIp(ip: string): boolean {
  const m = ip.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const n = ((+m[1] << 24) >>> 0) + (+m[2] << 16) + (+m[3] << 8) + +m[4];
    return CF_V4.some(([base, bits]) => n >>> (32 - bits) === base >>> (32 - bits));
  }
  const v6 = ip.toLowerCase();
  return /^(2606:4700|2803:f800|2405:b500|2405:8100|2a06:98c0|2a06:98c1|2c0f:f248):/.test(v6);
}

const sameName = (a: string | null | undefined, b: string) => !!a && a.toLowerCase().replace(/\.$/, "") === b;

/** This name reaches us: a CNAME to our target, or (flattened / ALIAS) the
 *  same addresses as our target. */
function reachesUs(n: NameDns, ours: DnsSnapshot["ours"]): boolean {
  if (sameName(n.cname, CNAME_TARGET)) return true;
  const hit = (xs: string[], ys: string[]) => xs.some((x) => ys.includes(x));
  return hit(n.a, ours.a) || hit(n.aaaa, ours.aaaa);
}

function show(list: string[]): string {
  return list.slice(0, 3).join(", ") + (list.length > 3 ? ", ..." : "");
}

/** Check the record for one name (the website address, or the bare domain). */
function checkName(
  hostname: string,
  n: NameDns,
  snap: DnsSnapshot,
  provider: Provider,
  isApex: boolean,
  doubled: NameDns | null
): Check {
  const title = `${hostname} record`;
  const need = isApex
    ? `${hostname} pointing to ${CNAME_TARGET} (record type ${provider.apexType || "ALIAS"})`
    : `a CNAME record for ${hostname} pointing to ${CNAME_TARGET} (CNAME: a record that points one name to another)`;
  if (reachesUs(n, snap.ours)) return { ok: true, title };
  if (n.servfail) {
    return {
      ok: false,
      title,
      weSee: `The internet can't look up ${hostname}: the lookup fails.`,
      weNeed: need,
      fix: `This usually means the domain's security setting (DNSSEC) doesn't match its nameservers, often right after moving the domain. Turn DNSSEC off at the company where you bought ${snap.zone}, or ask them to fix it.`,
    };
  }
  if (n.cname) {
    const zoneSuffix = "." + snap.zone;
    if (n.cname === CNAME_TARGET + zoneSuffix) {
      return {
        ok: false,
        title,
        weSee: `${hostname} points to ${n.cname}.`,
        weNeed: need,
        fix: `${provider.name === PROVIDERS.other.name ? "Your provider" : provider.name} added your domain to the end of the value. Put a dot at the end: ${CNAME_TARGET}.`,
      };
    }
    return {
      ok: false,
      title,
      weSee: `${hostname} now points to ${n.cname}.`,
      weNeed: need,
      fix: `Change the value of the "${nameField(hostname, snap.zone, provider)}" record to "${targetValue(provider)}". That replaces the old website on this address.`,
    };
  }
  if (n.a.length || n.aaaa.length) {
    const all = [...n.a, ...n.aaaa];
    if (provider.key === "cloudflare" && all.every(isCloudflareIp)) {
      return {
        ok: false,
        title,
        weSee: `${hostname} goes through Cloudflare's proxy (orange cloud), so we can't see where it points.`,
        weNeed: need + ", with Proxy status DNS only",
        fix: `In Cloudflare, edit the record for "${nameField(hostname, snap.zone, provider)}": set the target to ${CNAME_TARGET} and click the orange cloud so it turns grey (DNS only).`,
      };
    }
    if (isApex && provider.apex === "alias" && provider.key === "gandi" && n.dnssec) {
      return {
        ok: false,
        title,
        weSee: `${hostname} has the address ${show(all)}, and DNSSEC is on.`,
        weNeed: need,
        fix: "Gandi's ALIAS record doesn't work with DNSSEC on. Turn DNSSEC off for this domain at Gandi, or forward the bare domain to www instead.",
      };
    }
    return {
      ok: false,
      title,
      weSee: `${hostname} has an old address record (A${n.aaaa.length ? "/AAAA" : ""}): ${show(all)}.`,
      weNeed: need,
      fix: isApex
        ? `Delete the A and AAAA records for the bare domain, then add the new record (type ${provider.apexType || "ALIAS"}). Keep MX and TXT records: they are for email.`
        : `Delete the A and AAAA records named "${nameField(hostname, snap.zone, provider)}", then add the CNAME record. A name can't have both.`,
    };
  }
  if (doubled && (doubled.cname || doubled.a.length || doubled.aaaa.length)) {
    const name = nameField(hostname, snap.zone, provider);
    return {
      ok: false,
      title,
      weSee: `A record for ${hostname}.${snap.zone}: the full domain was typed in the ${provider.labels.name} field, and ${provider.name === PROVIDERS.other.name ? "the provider" : provider.name} added ${snap.zone} again.`,
      weNeed: need,
      fix: `Edit that record and change the ${provider.labels.name} to just "${name}".`,
    };
  }
  return {
    ok: false,
    title,
    weSee: `No record for ${hostname} yet.`,
    weNeed: need,
    fix: snap.nsChanging
      ? `Your domain's nameservers were changed recently and the change is still spreading over the internet (this can take a few hours). Add the record at ${provider.name}; we keep checking.`
      : `Add the record at ${provider.name}. If you just added it, give it a few minutes: we keep checking.`,
  };
}

export function diagnose(opts: {
  hostname: string;
  snap: DnsSnapshot;
  provider: ProviderKey;
  /** Cloudflare for SaaS status (null before the hostname is created) */
  cfStatus: string | null;
  sslStatus: string | null;
  /** Errors Cloudflare reported (plain text, untrusted) */
  cfErrors?: string[];
  /** The bare domain is part of the setup (an alias hostname exists) */
  apexHostname?: string | null;
}): Diagnosis {
  const { hostname, snap } = opts;
  const provider = PROVIDERS[opts.provider] || PROVIDERS.other;
  const checks: Check[] = [];
  const live = opts.cfStatus === "active" && opts.sslStatus === "active";

  if (!snap.zoneFound) {
    checks.push({
      ok: false,
      title: "Domain",
      weSee: `We can't find ${snap.zone} on the internet.`,
      weNeed: `${snap.zone} registered, with nameservers`,
      fix: "Check the spelling. If you bought the domain just now, wait an hour and we'll check again.",
    });
  }
  const hostCheck = snap.zoneFound ? checkName(hostname, snap.host, snap, provider, hostname === snap.zone, snap.doubled) : null;
  if (hostCheck) checks.push(hostCheck);
  if (snap.txtFound === false) {
    checks.push({
      ok: false,
      title: "Ownership record",
      weSee: `No TXT record at _openpolsia.${hostname} yet.`,
      weNeed: "the TXT record from the steps (this domain was used on OpenPolsia before, so we check that it's yours)",
      fix: `Add the TXT record at ${provider.name}. In the ${provider.labels.name} field type only "${nameField("_openpolsia." + hostname, snap.zone, provider)}".`,
    });
  }
  // When the record is right but it still doesn't work, Cloudflare's own
  // errors are the best explanation
  const errs = (opts.cfErrors || []).filter(Boolean).slice(0, 2);
  const recordOk = !!hostCheck?.ok && snap.txtFound !== false;
  if (recordOk && !live && errs.length) {
    checks.push({ ok: false, title: "Padlock (secure connection)", weSee: errs.join(" "), fix: "This often fixes itself within an hour. If it stays, remove the domain and connect it again." });
  }

  let apex: Diagnosis["apex"] = null;
  if (opts.apexHostname && snap.apex) {
    const c = checkName(opts.apexHostname, snap.apex, snap, provider, true, null);
    if (c.ok && snap.apexTxtFound === false) {
      apex = {
        hostname: opts.apexHostname,
        ok: false,
        check: { ok: false, title: `${opts.apexHostname} ownership record`, weSee: `No TXT record at _openpolsia.${opts.apexHostname} yet.`, weNeed: "the TXT record from the steps", fix: `Add the TXT record at ${provider.name}.` },
      };
    } else apex = { hostname: opts.apexHostname, ok: c.ok, check: c };
  }

  const stage: Stage = live ? "live" : recordOk ? "ssl" : "record";
  const summary = live
    ? `${hostname} is live.`
    : stage === "ssl"
      ? `The record for ${hostname} is right. Now the secure connection (the padlock) is being set up; this usually takes a few minutes.`
      : checks.find((c) => !c.ok)?.weSee
        ? `Not connected yet. We see: ${checks.find((c) => !c.ok)!.weSee} ${checks.find((c) => !c.ok)!.fix || ""}`.trim()
        : `Looking for your record for ${hostname}.`;
  return { stage, summary, recordOk, checks, apex };
}

/** The diagnosis as plain text (emails, AI). */
export function diagnosisText(d: Diagnosis): string {
  const out = [d.summary];
  for (const c of d.checks.filter((c) => !c.ok)) {
    out.push("");
    out.push(c.title + ":");
    if (c.weSee) out.push("  We see: " + c.weSee);
    if (c.weNeed) out.push("  We need: " + c.weNeed);
    if (c.fix) out.push("  What to do: " + c.fix);
  }
  if (d.apex && !d.apex.ok) {
    out.push("");
    out.push(d.apex.check.title + ":");
    if (d.apex.check.weSee) out.push("  We see: " + d.apex.check.weSee);
    if (d.apex.check.fix) out.push("  What to do: " + d.apex.check.fix);
  }
  return out.join("\n");
}
