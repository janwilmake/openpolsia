// Guided setup for a founder's own domain: which DNS provider hosts it (by
// its nameservers), a few short steps and the exact records to add there
// (with the field names that provider uses; the bare domain example.com is
// set up together with www where the provider can point it to us, else one
// forwarding step or one line), and a diagnosis of what the live DNS shows:
// one short line per problem for the domain page, the longer "we see / we
// need" for the AI and the emails. Pure functions: the DNS answers come from
// domain-dns.ts. Used by the domain page, the share page, the emails and the
// AI's checkDomain tool, so they all say the same thing.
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
  /** Where forwarding lives in that provider's menus (short, after "Forward example.com to https://www.example.com") */
  forwardHow?: string;
  /** Where the DNS records are in that provider's menus (step 1) */
  open?: string;
  /** The default record that provider adds and that is in the way (step 2) */
  clean?: string;
  /** One more short note for step 3 */
  add?: string;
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
    open: "DNS, then Records",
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
    forwardHow: 'in GoDaddy under "Forwarding", "Add forwarding", type "Permanent (301)"',
    clean: 'GoDaddy usually has a "www" record already: edit that one instead',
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
    open: 'Domain List, "Manage", then "Advanced DNS"',
    clean: 'also the "URL Redirect Record" Namecheap adds',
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
    forwardHow: 'in IONOS under "Redirect" (or "Forward"), as an HTTP redirect (301)',
    clean: "IONOS often has an A or AAAA record for www",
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
    forwardHow: 'under "DNS", "Domain forwarding", permanent (301), with SSL on',
    clean: 'the "Squarespace Defaults" records for www',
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
    open: 'turn off "TransIP settings" there first, or your records are replaced',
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
    clean: "Hostinger adds an A record for www by default",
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
    forwardHow: 'in OVHcloud under "Redirection", visible and permanent',
    clean: "OVHcloud often has one for www already",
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
    clean: "also Porkbun's parking record to pixie.porkbun.com",
  }),
  route53: P({
    key: "route53",
    name: "Amazon Route 53",
    helpUrl: "https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resource-record-sets-creating.html",
    labels: { type: "Record type", name: "Record name", value: "Value" },
    apexName: "(leave empty)",
    valueDot: false,
    apex: "none",
    add: 'Leave "Alias" off: it is a normal CNAME record.',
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
    apexNote: "Gandi's ALIAS doesn't work with DNSSEC on.",
    clean: "Gandi adds one for www that points to its parking page",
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
    forwardHow: 'most providers call this "Forwarding" or "Redirect"; pick permanent (301)',
    open: 'look for "DNS", "DNS records" or "Zone editor"',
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
  /** The bare domain (only when the website address is www.<zone>), or
   *  www.<zone> when the bare domain is the address (mode "www") */
  apex: null | {
    hostname: string;
    mode: "flatten" | "alias" | "forward" | "none" | "www";
    records: RecordRow[];
    forwardHttps?: boolean;
    text: string;
  };
  /** Every record to add, in one table: the website address, and the bare
   *  domain's record where the provider can point it to us (both together) */
  table: RecordRow[];
  /** Show the Proxy column (Cloudflare: every record DNS only) */
  proxy: boolean;
  /** The short numbered steps (at most 4) */
  steps: string[];
  /** One line about the bare domain when the provider can't do it (not a
   *  step); null when there is nothing to say */
  bareNote: string | null;
}

export function buildGuide(opts: {
  hostname: string;
  zone: string;
  provider: ProviderKey;
  txt?: { name: string; value: string } | null;
  apexTxt?: { name: string; value: string } | null;
  /** false: never a bare domain (a preview address) */
  bare?: boolean;
  /** The bare domain is the address and www.<zone> goes (or can go) to it */
  www?: boolean;
  /** false: the bare domain (or www) isn't ours to point (not added, stopped, or
   *  connected elsewhere): its record stays out of the table and step 2, so
   *  the founder is never told to delete what serves it now */
  bareInTable?: boolean;
  /** Records of other ticked names of the same domain (the preview
   *  address, "*"), in the same table */
  extra?: RecordRow[];
}): Guide {
  const p = PROVIDERS[opts.provider] || PROVIDERS.other;
  const { hostname, zone } = opts;
  // The bare domain itself as the address: the provider's record type for it
  const apexAddress = hostname === zone;
  const records: RecordRow[] = [
    { type: apexAddress ? p.apexType || "ALIAS" : "CNAME", name: nameField(hostname, zone, p), value: targetValue(p), fqdn: hostname, ...(apexAddress && p.apexNote ? { note: p.apexNote } : {}) },
  ];
  if (opts.txt) {
    records.push({
      type: "TXT",
      name: nameField(opts.txt.name, zone, p),
      value: opts.txt.value,
      fqdn: opts.txt.name,
      note: "Needed once: this domain was used on OpenPolsia before, so we check that it's yours.",
    });
  }
  const www = "https://" + hostname;
  const pname = p.key === "other" ? `the company where you bought ${zone}` : p.name;
  let apex: Guide["apex"] = null;
  let bareNote: string | null = null;
  let forwardStep: string | null = null;
  if (opts.bare !== false && hostname === "www." + zone) {
    if (p.apex === "flatten" || p.apex === "alias") {
      const rows: RecordRow[] = [{ type: p.apexType || "ALIAS", name: p.apexName, value: targetValue(p), fqdn: zone, note: p.apexNote }];
      if (opts.apexTxt) rows.push({ type: "TXT", name: nameField(opts.apexTxt.name, zone, p), value: opts.apexTxt.value, fqdn: opts.apexTxt.name });
      apex = {
        hostname: zone,
        mode: p.apex,
        records: rows,
        text: `The ${rows[0].type} record for ${p.apexName === "@" ? "@" : "the bare domain"} makes ${zone} work too: we send its visitors on to ${hostname}.`,
      };
    } else if (p.apex === "forward") {
      const https =
        p.forwardHttps === false ? ` (this works for http://${zone}, not https://${zone})` : p.forwardHttps === undefined ? ", with https if you can pick it" : "";
      forwardStep = `Forward ${zone} (without www) to ${www}, ${p.forwardHow || "permanent (301)"}${https}.`;
      apex = { hostname: zone, mode: "forward", records: [], forwardHttps: p.forwardHttps, text: forwardStep };
    } else {
      bareNote = `${p.name} can't point ${zone} (without www) to us, so visitors need the www. If ${p.name} can forward ${zone}, forward it to ${www}.`;
      apex = { hostname: zone, mode: "none", records: [], text: bareNote };
    }
  } else if (opts.www && apexAddress) {
    const name = "www." + zone;
    const rows: RecordRow[] = [{ type: "CNAME", name: nameField(name, zone, p), value: targetValue(p), fqdn: name }];
    if (opts.apexTxt) rows.push({ type: "TXT", name: nameField(opts.apexTxt.name, zone, p), value: opts.apexTxt.value, fqdn: opts.apexTxt.name });
    apex = { hostname: name, mode: "www", records: rows, text: `The CNAME record for www makes ${name} work too: we send its visitors on to ${zone}.` };
  }
  const apexRows = apex && opts.bareInTable !== false ? apex.records : [];
  const extra = opts.extra || [];
  const extraNames = extra.filter((r) => r.type !== "TXT");
  const table = [records[0], ...apexRows.slice(0, 1), ...extraNames, ...records.slice(1), ...apexRows.slice(1), ...extra.filter((r) => r.type === "TXT")];
  const whoList = [
    `"${records[0].name}"`,
    ...(apexRows.length ? [apex?.mode === "www" ? '"www"' : p.apexName === "@" ? '"@"' : "the bare domain"] : []),
    ...extraNames.map((r) => `"${r.name}"`),
  ];
  const who = whoList.length > 1 ? whoList.slice(0, -1).join(", ") + " and " + whoList[whoList.length - 1] : whoList[0];
  const steps = [
    `Sign in at ${pname} and open the DNS records of ${zone}${p.open ? ` (${p.open})` : ""}.`,
    `Delete any A, AAAA or CNAME record for ${who}${p.clean ? ` (${p.clean})` : ""}.${apexRows.length || apexAddress ? " Keep MX and TXT records: they are for email." : ""}`,
    `Add ${table.length > 1 ? "these records" : "this record"}. Type only "${records[0].name}" in the ${p.labels.name} field, not ${hostname}.${p.add ? " " + p.add : ""}`,
    ...(forwardStep ? [forwardStep] : []),
  ];
  return {
    hostname,
    zone,
    provider: { key: p.key, name: p.name, helpUrl: p.helpUrl },
    labels: p.labels,
    records,
    apex,
    table,
    proxy: p.key === "cloudflare",
    steps,
    bareNote,
  };
}

/** Index of the step that the record table belongs to. */
export const TABLE_STEP = 2;

/** The steps as plain text (copy button, share page, emails, the AI). */
export function guideText(g: Guide): string {
  const lines: string[] = [`Connect ${g.hostname} to its website`, ""];
  g.steps.forEach((s, i) => {
    lines.push(`${i + 1}. ${s}${i === 0 && g.provider.helpUrl ? " Help: " + g.provider.helpUrl : ""}`);
    if (i !== TABLE_STEP) return;
    for (const r of g.table) {
      lines.push(`   ${g.labels.type}: ${r.type} | ${g.labels.name}: ${r.name} | ${g.labels.value}: ${r.value}${g.proxy ? " | Proxy status: DNS only" : ""}`);
      if (r.note) lines.push(`   (${r.note})`);
    }
  });
  if (g.bareNote) lines.push("", g.bareNote);
  lines.push("", "Changes usually show up within minutes, sometimes up to an hour.");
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
  /** What's wrong and what to do, in one short line (the dashboard and the
   *  share page show only this). Empty when nothing is wrong yet: the record
   *  just isn't there (the status line says so). */
  line?: string;
  /** The longer form (the AI's checkDomain tool and the emails) */
  weSee?: string;
  weNeed?: string;
  fix?: string;
}

/** A name that shows only Cloudflare's addresses: "us" (it reaches us),
 *  "unknown" (its zone is ours and we couldn't read it), "unclear" (the
 *  address gave no usable answer) or null (it doesn't); domain-reach.ts */
export type Proxied = "us" | "unknown" | "unclear" | null;

export interface Diagnosis {
  stage: Stage;
  /** One line for the founder (and the AI) */
  summary: string;
  /** DNS for the website address is right */
  recordOk: boolean;
  checks: Check[];
  apex: null | { hostname: string; ok: boolean; check: Check };
  /** A move without downtime (domain-move.ts): which of step 1's records
   *  DNS showed (fqdn -> seen) */
  moveSeen?: Record<string, boolean>;
  /** DNS shows only Cloudflare's proxy for the website address: what we
   *  found behind it */
  proxied?: Proxied;
  /** It doesn't reach us but redirects to this live address of the same company */
  redirectsTo?: string;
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
  return /^(2400:cb00|2606:4700|2803:f800|2405:b500|2405:8100|2a06:98c[0-7]|2c0f:f248):/.test(v6);
}

const sameName = (a: string | null | undefined, b: string) => !!a && a.toLowerCase().replace(/\.$/, "") === b;

/** This name reaches us: a CNAME to our target, or (flattened / ALIAS) the
 *  same addresses as our target. */
export function reachesUs(n: NameDns, ours: DnsSnapshot["ours"]): boolean {
  if (sameName(n.cname, CNAME_TARGET)) return true;
  const hit = (xs: string[], ys: string[]) => xs.some((x) => ys.includes(x));
  return hit(n.a, ours.a) || hit(n.aaaa, ours.aaaa);
}

function show(list: string[]): string {
  return list.slice(0, 3).join(", ") + (list.length > 3 ? ", ..." : "");
}

/** Public DNS shows only Cloudflare's own addresses for this name: its
 *  record is proxied (orange cloud), so DNS can't say whether it reaches us. */
export function behindProxy(n: NameDns | null, snap: Pick<DnsSnapshot, "ours">, provider: ProviderKey): boolean {
  if (!n || provider !== "cloudflare" || n.servfail || n.cname || reachesUs(n, snap.ours)) return false;
  const all = [...n.a, ...n.aaaa];
  return all.length > 0 && all.every(isCloudflareIp);
}

/** Check the record for one name (the website address, or the bare domain). */
function checkName(
  hostname: string,
  n: NameDns,
  snap: DnsSnapshot,
  provider: Provider,
  isApex: boolean,
  doubled: NameDns | null,
  proxied: Proxied = null
): Check {
  const title = `${hostname} record`;
  const need = isApex
    ? `${hostname} pointing to ${CNAME_TARGET} (record type ${provider.apexType || "ALIAS"})`
    : `a CNAME record for ${hostname} pointing to ${CNAME_TARGET} (CNAME: a record that points one name to another)`;
  const pname = provider.name === PROVIDERS.other.name ? "your provider" : provider.name;
  if (reachesUs(n, snap.ours)) return { ok: true, title };
  if (n.servfail) {
    return {
      ok: false,
      title,
      line: `${hostname} can't be looked up (DNSSEC doesn't match): turn DNSSEC off where you bought ${snap.zone}.`,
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
        line: `${hostname} points to ${n.cname}: ${pname} added your domain to the value. Type it with a dot at the end: ${CNAME_TARGET}.`,
        weSee: `${hostname} points to ${n.cname}.`,
        weNeed: need,
        fix: `${provider.name === PROVIDERS.other.name ? "Your provider" : provider.name} added your domain to the end of the value. Put a dot at the end: ${CNAME_TARGET}.`,
      };
    }
    return {
      ok: false,
      title,
      line: `${hostname} points to ${n.cname}: change it to ${targetValue(provider)}.`,
      weSee: `${hostname} now points to ${n.cname}.`,
      weNeed: need,
      fix: `Change the value of the "${nameField(hostname, snap.zone, provider)}" record to "${targetValue(provider)}". That replaces the old website on this address.`,
    };
  }
  if (n.a.length || n.aaaa.length) {
    const all = [...n.a, ...n.aaaa];
    if (behindProxy(n, snap, provider.key)) {
      if (proxied === "us") return { ok: true, title };
      if (proxied === "unknown") {
        return { ok: false, title, weSee: `We couldn't check the record for ${hostname} just now.`, fix: "Nothing to do: we check again within 15 minutes." };
      }
      if (proxied === "unclear") {
        return {
          ok: false,
          title,
          line: `${hostname} goes through Cloudflare's proxy and didn't answer our check. DNS only (grey cloud) settles it.`,
          weSee: `${hostname} goes through Cloudflare's proxy (orange cloud) and didn't answer our check, so we can't tell whether it reaches us.`,
          weNeed: need,
          fix: `If it doesn't work: in Cloudflare, set the record to ${CNAME_TARGET} and DNS only (grey cloud).`,
        };
      }
      return {
        ok: false,
        title,
        line: `${hostname} goes through Cloudflare's proxy: point it to ${CNAME_TARGET} and switch the orange cloud to grey (DNS only).`,
        weSee: `${hostname} goes through Cloudflare's proxy (orange cloud), so we can't see where it points.`,
        weNeed: need + ", with Proxy status DNS only",
        fix: `In Cloudflare, edit the record for "${nameField(hostname, snap.zone, provider)}": set the target to ${CNAME_TARGET} and click the orange cloud so it turns grey (DNS only).`,
      };
    }
    if (isApex && provider.apex === "alias" && provider.key === "gandi" && n.dnssec) {
      return {
        ok: false,
        title,
        line: `${hostname}: Gandi's ALIAS doesn't work with DNSSEC on. Turn DNSSEC off at Gandi.`,
        weSee: `${hostname} has the address ${show(all)}, and DNSSEC is on.`,
        weNeed: need,
        fix: "Gandi's ALIAS record doesn't work with DNSSEC on. Turn DNSSEC off for this domain at Gandi, or forward the bare domain to www instead.",
      };
    }
    return {
      ok: false,
      title,
      line: `${hostname} still points to an old address (${show(all)}): delete its A${n.aaaa.length ? " and AAAA" : ""} record${isApex ? " (keep MX and TXT)" : ""}.`,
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
      line: `The record became ${hostname}.${snap.zone}: change the ${provider.labels.name} to just "${name}".`,
      weSee: `A record for ${hostname}.${snap.zone}: the full domain was typed in the ${provider.labels.name} field, and ${provider.name === PROVIDERS.other.name ? "the provider" : provider.name} added ${snap.zone} again.`,
      weNeed: need,
      fix: `Edit that record and change the ${provider.labels.name} to just "${name}".`,
    };
  }
  return {
    ok: false,
    title,
    // Nothing wrong yet: the record just isn't there
    line: snap.nsChanging ? "Your nameservers changed recently: it can take a few hours before the record shows." : "",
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
  /** The bare domain (or www of a bare address) is part of the setup (an alias hostname exists) */
  apexHostname?: string | null;
  /** What is behind Cloudflare's proxy, for a name that is (behindProxy) */
  proxied?: Proxied;
  apexProxied?: Proxied;
  /** The live address of the same company it redirects to, when it doesn't reach us */
  redirectsTo?: string | null;
}): Diagnosis {
  const { hostname, snap } = opts;
  const provider = PROVIDERS[opts.provider] || PROVIDERS.other;
  const checks: Check[] = [];
  const live = opts.cfStatus === "active" && opts.sslStatus === "active";

  if (!snap.zoneFound) {
    checks.push({
      ok: false,
      title: "Domain",
      line: `We can't find ${snap.zone} on the internet. Check the spelling; a domain bought just now can take an hour.`,
      weSee: `We can't find ${snap.zone} on the internet.`,
      weNeed: `${snap.zone} registered, with nameservers`,
      fix: "Check the spelling. If you bought the domain just now, wait an hour and we'll check again.",
    });
  }
  const to = opts.redirectsTo;
  const hostCheck: Check | null = to ? { ok: false, title: `${hostname} record`, weSee: `${hostname} sends visitors to ${to}: that works, nothing to do.` } : snap.zoneFound ? checkName(hostname, snap.host, snap, provider, hostname === snap.zone, snap.doubled, opts.proxied) : null;
  if (hostCheck) checks.push(hostCheck);
  if (snap.txtFound === false) {
    checks.push({
      ok: false,
      title: "Ownership record",
      line: hostCheck?.ok ? `The record for ${hostname} is right; the TXT record (_openpolsia) isn't there yet.` : "",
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
    checks.push({
      ok: false,
      title: "Padlock (secure connection)",
      line: `Cloudflare says: ${errs.join(" ").slice(0, 200)} This often fixes itself within an hour.`,
      weSee: errs.join(" "),
      fix: "This often fixes itself within an hour. If it stays, remove the domain and connect it again.",
    });
  }

  let apex: Diagnosis["apex"] = null;
  if (opts.apexHostname && snap.apex) {
    const c = checkName(opts.apexHostname, snap.apex, snap, provider, opts.apexHostname !== "www." + hostname, null, opts.apexProxied);
    if (c.ok && snap.apexTxtFound === false) {
      apex = {
        hostname: opts.apexHostname,
        ok: false,
        check: {
          ok: false,
          title: `${opts.apexHostname} ownership record`,
          line: `The record for ${opts.apexHostname} is right; its TXT record (_openpolsia) isn't there yet.`,
          weSee: `No TXT record at _openpolsia.${opts.apexHostname} yet.`,
          weNeed: "the TXT record from the steps",
          fix: `Add the TXT record at ${provider.name}.`,
        },
      };
    } else apex = { hostname: opts.apexHostname, ok: c.ok, check: c };
  }

  const stage: Stage = live ? "live" : recordOk ? "ssl" : "record";
  const summary = live
    ? `${hostname} is live.`
    : stage === "ssl"
      ? `The record for ${hostname} is right. Now the secure connection (the padlock) is being set up; this usually takes a few minutes.`
      : (to || opts.proxied === "unknown" || opts.proxied === "unclear") && hostCheck
        ? `${hostCheck.weSee} ${hostCheck.fix || ""}`.trim()
        : checks.find((c) => !c.ok)?.weSee
          ? `Not connected yet. We see: ${checks.find((c) => !c.ok)!.weSee} ${checks.find((c) => !c.ok)!.fix || ""}`.trim()
          : `Looking for your record for ${hostname}.`;
  return { stage, summary, recordOk, checks, apex, ...(opts.proxied ? { proxied: opts.proxied } : {}), ...(to ? { redirectsTo: to } : {}) };
}

/** The first thing that's wrong, in one line (the dashboard card and the
 *  domain page), or null when nothing is wrong (maybe just not there yet). */
export function problemLine(d: Pick<Diagnosis, "checks"> | null | undefined): string | null {
  const c = (d?.checks || []).find((x) => !x.ok && x.line);
  return c?.line || null;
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
