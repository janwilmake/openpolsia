// The right mail records of a company's email domain, in one place: what
// each one should be (planMailDns, pure), and putting them right where the
// domain's DNS is ours (applyMailDns). Resend's own records (DKIM, the send
// subdomain's SPF, the receiving MX) are made by planMailRecords
// (mail-domain.ts); this adds the domain's DMARC policy and takes away what
// the previous DNS host left behind.
//
// Each check is done, fix (with the record) or waiting:
//   dkim       Resend's DKIM record(s) verified (Resend says so)
//   spf        the send subdomain's SPF verified; the domain's own SPF as it
//              is, unless it is the previous host's (below)
//   dmarc      one DMARC policy
//   mx         mail comes here when it receives here; another host next
//              to ours is named
//   leftovers  records the previous DNS host left that we put right
//   age        registered less than NEW_DOMAIN_QUIET_MS ago: on spam lists
//
// What we write, and only in a zone that is ours (bought here, moved here
// and active, granted to the company), only for a domain the company sends
// from here:
// - DMARC missing: ours, "v=DMARC1; p=none", once (mail_domain.dmarc_set_at):
//   a founder who deletes or changes it later keeps their choice; only
//   their own ask (setupEmail domain again, `force`) writes it again. No
//   rua: we have no reader for aggregate reports, a founder's inbox full of
//   XML helps nobody, and reports to a third party are worse. p=none is
//   what Gmail and Yahoo ask of senders; our mail passes DMARC by DKIM
//   (d= the domain) either way. Without reports there is no evidence about
//   other senders, so we never move it to quarantine ourselves (that can
//   come back once we read DMARC reports).
// - DMARC the previous host's: copied in the DNS move (dns_move.copied),
//   a CNAME to a known web host (WEB_HOSTS: mijndomein's
//   dmarc-reject.mijndomein.nl, its policy and its reports). Replaced by
//   ours at the strength it had (p and pct), never stronger. Cloudflare
//   allows no TXT next to a CNAME, so the CNAME goes first: the value
//   meant is kept (mail_domain.dmarc_pending) and a retry writes that, not
//   p=none. A CNAME to anything else
//   (Valimail, EasyDMARC, dmarcian, OnDMARC, the founder's other domain)
//   is the founder's and stays.
// - The domain's SPF, only the record(s) copied in the move, only when all
//   its mail comes here (our MX the only one): without a mailbox host's
//   include (MAILBOX_HOSTS: nobody has a mailbox there any more), a web
//   host's include only when the domain and www no longer point at it
//   (WEB_HOSTS: it relays its sites' contact forms), "mx" (ours receives,
//   never sends), "a" when the domain points at us, "ptr". Other senders
//   (a newsletter tool's include, ip4) stay; two copied records become one.
//   Once (mail_domain.spf_set_at): an old record the founder puts back stays.
// Never changed: an SPF or DMARC added since the move or in a zone bought
// here (the founder's: a deliberate p=reject stays), and nothing at all in
// a zone that isn't ours (advice only: the record to set at the provider).
// Runs when email is set up (setupEmail domain, also asked again), when a
// DNS move turns active (dnsMoveTick), within 30 minutes of a domain's
// verification and each domain once a day, a few an hour (mailDnsTick). The views
// (emailSetupStatus, domainStatus steps) only read, from public DNS: no
// Cloudflare call, no RDAP lookup.
import type { Env } from "../../platform/types";
import { CNAME_TARGET } from "../domains/domain-guide";
import { NEW_DOMAIN_QUIET_MS, doh, registeredAt } from "../domains/domain-dns";
import { edgeAccount, zoneOwner } from "../domains/domain-catchall";
import { getMailDomain, isReceivingRecord, storedRecords, txtContent, type MailDomainRow, type MailRecord } from "./mail-domain";

/** One record of the zone (Cloudflare's API, or public DNS without ids). */
export interface ZoneRecord {
  id?: string;
  type: string;
  name: string;
  content: string;
  priority?: number;
}

export type MailCheckKey = "dkim" | "spf" | "dmarc" | "mx" | "leftovers" | "age";
export interface MailCheck {
  key: MailCheckKey;
  name: string;
  state: "done" | "fix" | "waiting";
  todo: string;
  /** The record to add or change at the DNS provider */
  record?: { type: string; name: string; value: string };
  /** We put it right (a zone ours): Resend's records (setupEmail domain again), DMARC, SPF */
  weFix?: boolean;
}
export interface MailFix {
  op: "create" | "update" | "delete";
  /** The fixes of one name go together: one failing stops the rest of its group */
  group: "spf" | "dmarc";
  id?: string;
  type: string;
  name: string;
  content: string;
  why: string;
}

export interface MailDnsFacts {
  domain: string;
  /** The zone is the company's here: we write */
  ours: boolean;
  /** Records copied in the DNS move (show() lines, domain-admin.ts); [] when nothing was */
  copied: string[];
  /** Resend's records with their status */
  wanted: MailRecord[];
  /** Mail to the domain comes here (we asked Resend for receiving) */
  receiving: boolean;
  /** The zone's records at the domain itself, www and _dmarc */
  records: ZoneRecord[];
  /** The DMARC policy public DNS shows (through a CNAME too); "" none; null no answer */
  dmarcSeen: string | null;
  /** We wrote its DMARC before (mail_domain.dmarc_set_at): not again by ourselves */
  dmarcSetBefore?: boolean;
  /** The old host's DMARC went, ours (this value) didn't come yet (mail_domain.dmarc_pending) */
  dmarcPending?: string | null;
  /** We cleaned its SPF before (mail_domain.spf_set_at): not again by ourselves */
  spfSetBefore?: boolean;
  /** The founder asked (setupEmail domain again): DMARC may be written again */
  force?: boolean;
  registeredAt?: string | null;
  now?: number;
}

/** Our records carry this comment at Cloudflare (planMailRecords' too) */
export const OUR_COMMENT = "OpenPolsia";
export const DMARC_COMMENT = `${OUR_COMMENT} mail: DMARC`;

/** Mailbox providers: their SPF include only lets their own mailboxes send.
 *  With our MX the domain's only one, nobody has a mailbox there. */
export const MAILBOX_HOSTS = ["google.com", "googlemail.com", "outlook.com", "zoho.com", "zoho.eu", "messagingengine.com", "protonmail.ch", "icloud.com", "yandex.net", "mailbox.org", "mxroute.com", "privateemail.com"];
/** Web hosts (that also ran the domain's DNS): their include also lets
 *  their web servers send (a site's contact form), so it goes only once the
 *  domain and www point at us. Their DMARC CNAME is theirs, not the founder's. */
export const WEB_HOSTS = [
  "mijndomein.nl", "mijndomeinhosting.nl", "yourdomainprovider.net", "transip.email", "transip.nl", "hostnet.nl", "versio.nl", "antagonist.nl", "vimexx.nl", "strato.de", "strato.com",
  "one.com", "secureserver.net", "ovh.net", "kundenserver.de", "ionos.com", "1and1.com", "gandi.net", "hostinger.com", "infomaniak.ch", "hostpoint.ch"
];

const host = (s: string) => String(s || "").trim().toLowerCase().replace(/\.$/, "");
const under = (name: string, d: string) => name === d || name.endsWith("." + d);
const valueOf = (r: ZoneRecord) => (r.type.toUpperCase() === "TXT" ? txtContent(r.content) : host(r.content));
const isSpf = (r: ZoneRecord) => r.type.toUpperCase() === "TXT" && /^v=spf1(\s|$)/i.test(valueOf(r));
const isDmarc = (v: string) => /^v=DMARC1\s*(;|$)/i.test(v);

/** A record was copied in the DNS move: the previous host's, as it was
 *  (an MX line ends with its priority) */
export function wasCopied(r: ZoneRecord, copied: string[]): boolean {
  const type = r.type.toUpperCase();
  const base = `${type} ${host(r.name)} ${valueOf(r)}`;
  return copied.some((line) => line === base || (type === "MX" && line.startsWith(base + " (")));
}

/** A DMARC record's tags (p, sp, rua, ...), names lowercase. */
export function dmarcTags(v: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of v.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  return out;
}

const STRENGTH = ["none", "quarantine", "reject"];
/** The policy of a DMARC value (none when unknown) */
const policyOf = (v: string | null): string => {
  const p = (v && isDmarc(v) ? dmarcTags(v).p || "" : "").toLowerCase();
  return STRENGTH.includes(p) ? p : "none";
};
/** Our DMARC value: p; sp when the one it replaces set subdomains apart (sp = p says nothing);
 *  pct when it applied to part of the mail */
export const ourDmarc = (p = "none", pct?: number, sp?: string) =>
  `v=DMARC1; p=${STRENGTH.includes(p) ? p : "none"}${sp && sp !== p && STRENGTH.includes(sp) ? `; sp=${sp}` : ""}${p !== "none" && pct !== undefined && pct >= 0 && pct < 100 ? `; pct=${Math.floor(pct)}` : ""}`;
/** Ours as strict as `v`, never stricter nor weaker: its p, sp and pct */
const asStrict = (v: string | null) => {
  const t = v && isDmarc(v) ? dmarcTags(v) : {};
  const pct = /^\d+$/.test(t.pct || "") ? Number(t.pct) : undefined;
  return ourDmarc(policyOf(v), pct, (t.sp || "").toLowerCase() || undefined);
};

/** The report addresses' domains outside `domain` (a third party gets them) */
function foreignReports(v: string, domain: string): string[] {
  const t = dmarcTags(v);
  const doms = [t.rua, t.ruf]
    .filter(Boolean)
    .flatMap((x) => x.split(","))
    .map((x) => host(x.replace(/^\s*mailto:/i, "").split("!")[0].split("@")[1] || ""))
    .filter(Boolean);
  return [...new Set(doms.filter((d) => !under(d, domain)))];
}

/** An SPF value without what no longer sends: with all mail here (mxOurs)
 *  "mx" and a mailbox host's include or redirect; a web host's only when
 *  the site moved too (siteAtUs); "a" when the domain points at us
 *  (apexAtUs); "ptr". "+all" and "?all" become "~all". */
export function cleanSpf(value: string, o: { mxOurs: boolean; apexAtUs: boolean; siteAtUs: boolean }): { value: string; dropped: string[] } {
  const parts = value.trim().split(/\s+/).slice(1);
  const kept: string[] = [];
  const dropped: string[] = [];
  let all = "";
  let redirect = false;
  for (const p of parts) {
    const m = p.toLowerCase().match(/^([+~?-]?)([a-z0-9]+)(?:[:=](.*))?$/);
    if (!m) {
      kept.push(p);
      continue;
    }
    const [, q, mech, arg = ""] = m;
    const target = host(arg.split("/")[0]);
    const viaInclude = mech === "include" || mech === "redirect";
    const gone =
      mech === "ptr" ||
      (mech === "mx" && !target && o.mxOurs) ||
      (mech === "a" && !target && o.apexAtUs) ||
      (viaInclude && o.mxOurs && MAILBOX_HOSTS.some((d) => under(target, d))) ||
      (viaInclude && o.mxOurs && o.siteAtUs && WEB_HOSTS.some((d) => under(target, d)));
    if (gone) {
      dropped.push(p);
      continue;
    }
    if (mech === "all") {
      all = q === "-" ? "-all" : "~all";
      continue;
    }
    if (mech === "redirect") redirect = true;
    kept.push(p);
  }
  if (!all && !redirect) all = "~all";
  return { value: ["v=spf1", ...kept, ...(all && !redirect ? [all] : [])].join(" "), dropped };
}

/** One SPF value of several: their mechanisms together; "-all" only when
 *  every one ended so, else "~all". */
export function mergeSpf(values: string[]): string {
  if (values.length === 1) return values[0];
  const mechs = [...new Set(values.flatMap((v) => v.split(/\s+/).slice(1)).filter((m) => !/^[+~?-]?all$/i.test(m)))];
  return ["v=spf1", ...mechs, values.every((v) => /(^|\s)-all$/i.test(v)) ? "-all" : "~all"].join(" ");
}

/** `name` points at us (our records are a CNAME to our fallback), or at
 *  nothing: no other host serves a site there. An address record is never
 *  taken as ours: Cloudflare's proxy addresses (what public DNS shows of a
 *  flattened or proxied name) hide the origin, maybe the old host. So the
 *  views (public DNS) drop no more than the writer (Cloudflare's API). */
function atUs(records: ZoneRecord[], name: string): boolean {
  return records
    .filter((r) => host(r.name) === name && ["A", "AAAA", "CNAME"].includes(r.type.toUpperCase()))
    .every((r) => r.type.toUpperCase() === "CNAME" && host(r.content) === CNAME_TARGET);
}

/** What the domain's mail records should be, and what to change (only in a
 *  zone that is ours). Pure: the facts come from the caller. */
export function planMailDns(f: MailDnsFacts): { checks: MailCheck[]; fixes: MailFix[] } {
  const d = host(f.domain);
  const now = f.now ?? Date.now();
  const checks: MailCheck[] = [];
  const fixes: MailFix[] = [];
  const at = (name: string) => f.records.filter((r) => host(r.name) === name);
  const apex = at(d);
  const dmarcName = `_dmarc.${d}`;
  const leftovers: string[] = [];

  // DKIM, and the send subdomain's SPF: Resend checks them
  const dkim = f.wanted.filter((r) => r.purpose === "DKIM");
  const dkimOk = dkim.length > 0 && dkim.every((r) => r.status === "verified");
  checks.push(
    dkimOk
      ? { key: "dkim", name: "DKIM", state: "done", todo: `Every email is signed for ${d}` }
      : { key: "dkim", name: "DKIM", state: "fix", todo: "The DKIM record isn't verified yet", ...(f.ours ? { weFix: true } : {}), ...(dkim[0] ? { record: { type: dkim[0].type, name: dkim[0].fqdn, value: dkim[0].value } } : {}) }
  );

  // MX
  const ourMx = f.wanted.find((r) => isReceivingRecord(r, d));
  const mx = apex.filter((r) => r.type.toUpperCase() === "MX").map((r) => host(r.content));
  const others = mx.filter((h) => !ourMx || h !== ourMx.value);
  const allOurs = f.receiving && !!ourMx && mx.length > 0 && others.length === 0;
  if (f.receiving && ourMx) {
    if (!mx.includes(ourMx.value)) checks.push({ key: "mx", name: "MX", state: "fix", todo: `Mail to ${d} doesn't come here: its MX record is missing`, ...(f.ours ? { weFix: true } : {}), record: { type: "MX", name: d, value: ourMx.value } });
    else if (others.length) checks.push({ key: "mx", name: "MX", state: "fix", todo: `${others.join(", ")} also takes mail for ${d}: remove ${others.length === 1 ? "that MX record" : "those MX records"} so all of it comes here` });
    else checks.push({ key: "mx", name: "MX", state: "done", todo: `Mail to ${d} comes here` });
  } else {
    const hosts = mx.filter((h) => h !== ".");
    checks.push({ key: "mx", name: "MX", state: "done", todo: hosts.length ? `Mail to ${d} goes to ${hosts.slice(0, 2).join(", ")}, not here; replies to the AI come back by Reply-To` : `${d} takes no mail; replies to the AI come back by Reply-To` });
  }

  // SPF: the send subdomain's (Resend), then the domain's own
  const sendSpf = f.wanted.filter((r) => r.purpose === "SPF");
  const sendOk = sendSpf.some((r) => r.status === "verified");
  const spf = apex.filter(isSpf);
  let spfCheck: MailCheck = sendOk
    ? { key: "spf", name: "SPF", state: "done", todo: spf.length === 1 ? `${valueOf(spf[0])} (mail from here passes with send.${d})` : `Mail from here passes with send.${d}` }
    : { key: "spf", name: "SPF", state: "fix", todo: `send.${d}'s SPF record isn't verified yet`, ...(f.ours ? { weFix: true } : {}), ...(sendSpf[0] ? { record: { type: sendSpf[0].type, name: sendSpf[0].fqdn, value: sendSpf[0].value } } : {}) };
  // Only the previous host's (every SPF record copied in the move), only
  // when all the domain's mail comes here; the founder's stays as it is
  if (sendOk && f.ours && (!f.spfSetBefore || f.force) && allOurs && spf.length && spf.every((r) => wasCopied(r, f.copied))) {
    const o = { mxOurs: true, apexAtUs: atUs(f.records, d), siteAtUs: atUs(f.records, d) && atUs(f.records, `www.${d}`) };
    const cleaned = spf.map((r) => cleanSpf(valueOf(r), o));
    const merged = mergeSpf(cleaned.map((c) => c.value));
    const dropped = cleaned.flatMap((c) => c.dropped);
    if (spf.length > 1 || merged !== valueOf(spf[0])) {
      const why = dropped.length ? `the previous host's ${dropped.join(" ")} (no mail of ${d} goes there now)` : `${spf.length} SPF records (receivers then trust none)`;
      spfCheck = { key: "spf", name: "SPF", state: "fix", todo: `One SPF record: ${merged} (${why})`, weFix: true, record: { type: "TXT", name: d, value: merged } };
      leftovers.push(`SPF ${dropped.length ? dropped.join(" ") : `${spf.length} records`}`);
      // The extra ones first: one failing leaves every record copied, for the next run
      const [first, ...rest] = spf;
      for (const r of rest) fixes.push({ op: "delete", group: "spf", id: r.id, type: "TXT", name: d, content: valueOf(r), why });
      fixes.push({ op: "update", group: "spf", id: first.id, type: "TXT", name: d, content: merged, why });
    }
  }
  checks.push(spfCheck);

  // DMARC
  const dm = at(dmarcName);
  const cname = dm.find((r) => r.type.toUpperCase() === "CNAME");
  const txts = dm.filter((r) => r.type.toUpperCase() === "TXT" && isDmarc(valueOf(r)));
  const seen = f.dmarcSeen && isDmarc(f.dmarcSeen) ? f.dmarcSeen : null;
  // Ours to write: in our zone, once (a founder's later delete or change stays), or when they ask
  const mayWrite = f.ours && (!f.dmarcSetBefore || !!f.force);
  if (cname) {
    const target = host(cname.content);
    if (wasCopied(cname, f.copied) && WEB_HOSTS.some((h) => under(target, h))) {
      // The previous host's policy and reports: ours instead, as strict, never stricter
      const value = asStrict(seen);
      leftovers.push(`DMARC → ${target}`);
      if (f.ours && f.dmarcSeen === null) checks.push({ key: "dmarc", name: "DMARC", state: "waiting", todo: `${dmarcName} points at ${target}, the previous host's: DNS didn't answer for it, checked again later` });
      else {
        const away = seen ? foreignReports(seen, d) : [];
        checks.push({ key: "dmarc", name: "DMARC", state: "fix", todo: `${dmarcName} points at ${target}, the previous host's policy${away.length ? `, its reports go to ${away.join(", ")}` : ""}: ours instead (${value.slice(10)})`, weFix: mayWrite, record: { type: "TXT", name: dmarcName, value } });
        if (mayWrite) {
          fixes.push({ op: "delete", group: "dmarc", id: cname.id, type: "CNAME", name: dmarcName, content: target, why: "the previous host's DMARC" });
          fixes.push({ op: "create", group: "dmarc", type: "TXT", name: dmarcName, content: value, why: "the previous host's DMARC" });
        }
      }
    } else {
      checks.push({ key: "dmarc", name: "DMARC", state: "done", todo: `${seen ? `p=${policyOf(seen)}` : "set"}, through ${target}` });
    }
  } else if (txts.length > 1) {
    checks.push({ key: "dmarc", name: "DMARC", state: "fix", todo: `${txts.length} DMARC records at ${dmarcName}: receivers then use none. Keep one.` });
  } else if (txts.length === 1) {
    const v = valueOf(txts[0]);
    const away = foreignReports(v, d);
    checks.push({ key: "dmarc", name: "DMARC", state: "done", todo: `p=${policyOf(v)}${away.length ? `; its reports go to ${away.join(", ")}` : ""}` });
  } else if (f.ours && f.dmarcPending && isDmarc(f.dmarcPending) && !dm.length) {
    // The old host's went, ours didn't come: the value meant, as strict as the old one
    checks.push({ key: "dmarc", name: "DMARC", state: "fix", todo: `No DMARC policy at ${dmarcName}: we add ours (${f.dmarcPending.slice(10)}), as strict as the previous host's`, weFix: true, record: { type: "TXT", name: dmarcName, value: f.dmarcPending } });
    fixes.push({ op: "create", group: "dmarc", type: "TXT", name: dmarcName, content: f.dmarcPending, why: "the previous host's DMARC" });
  } else {
    checks.push({ key: "dmarc", name: "DMARC", state: "fix", todo: `No DMARC policy at ${dmarcName}${mayWrite ? ": we add one (p=none)" : ""}`, weFix: mayWrite, record: { type: "TXT", name: dmarcName, value: ourDmarc() } });
    if (mayWrite) fixes.push({ op: "create", group: "dmarc", type: "TXT", name: dmarcName, content: ourDmarc(), why: "no DMARC policy" });
  }

  // What the previous host left
  if (f.copied.length || leftovers.length)
    checks.push(leftovers.length ? { key: "leftovers", name: "Leftovers", state: "fix", todo: `From the previous DNS host: ${leftovers.join("; ")}`, weFix: fixes.length > 0 } : { key: "leftovers", name: "Leftovers", state: "done", todo: "None left from the previous DNS host" });

  // A new domain's first day
  if (f.registeredAt && Number.isFinite(Date.parse(f.registeredAt))) {
    const until = Date.parse(f.registeredAt) + NEW_DOMAIN_QUIET_MS;
    if (until > now)
      checks.push({
        key: "age",
        name: "Age",
        state: "waiting",
        todo: `Registered ${Math.max(1, Math.round((now - Date.parse(f.registeredAt)) / 3600_000))} hours ago: until ${new Date(until).toISOString().slice(0, 16).replace("T", " ")} UTC its mail lands in spam (new domains are on spam lists their first day)`
      });
  }
  return { checks, fixes };
}

/** The one thing for the founder's AI: only when there is something we
 *  write (a zone ours). Else none: what's left is the founder's to do at
 *  their provider, or their own choice (they removed our DMARC). */
export function mailDnsAsk(domain: string, checks: MailCheck[], ours: boolean): string | undefined {
  return ours && checks.some((c) => c.state === "fix" && c.weFix) ? `Fix the email records of ${domain}.` : undefined;
}

/** Advice for a record to fix that we don't write: the first, with the record to add */
export function mailDnsHint(checks: MailCheck[]): string | undefined {
  const c = checks.find((x) => x.state === "fix" && !x.weFix);
  if (!c) return undefined;
  return `${c.name}: ${c.todo}${c.record ? ` (add ${c.record.type} ${c.record.name}: ${c.record.value})` : ""}`;
}

// ---------- When a domain was registered: looked up once ----------

/** When the domain was registered: bought here (domain_registration), else
 *  what RDAP said (domain_registered). lookUp: ask RDAP when it was never
 *  asked, or said nothing, again at most hourly within the first
 *  NEW_DOMAIN_QUIET_MS of the first ask (only then does the age matter):
 *  set-ups, moves, the cron; never the views, which poll. */
export async function knownRegisteredAt(db: D1Database, domain: string, lookUp = false, now = Date.now()): Promise<string | null> {
  const d = host(domain);
  const reg = await db
    .prepare(`SELECT registered_at FROM domain_registration WHERE domain = ? AND state = 'registered' AND sandbox = 0 LIMIT 1`)
    .bind(d)
    .first<{ registered_at: string | null }>()
    .catch(() => null);
  if (reg?.registered_at) return reg.registered_at;
  const seen = await db
    .prepare(`SELECT registered_at, looked_at, retried_at FROM domain_registered WHERE domain = ?`)
    .bind(d)
    .first<{ registered_at: string | null; looked_at: string; retried_at: string | null }>()
    .catch(() => null);
  if (seen?.registered_at || !lookUp) return seen?.registered_at ?? null;
  if (seen && (now - Date.parse(seen.looked_at) > NEW_DOMAIN_QUIET_MS || now - Date.parse(seen.retried_at || seen.looked_at) < 3600_000)) return null;
  const at = await registeredAt(d);
  const t = new Date(now).toISOString();
  await (seen
    ? db.prepare(`UPDATE domain_registered SET registered_at = ?, retried_at = ? WHERE domain = ?`).bind(at, t, d)
    : db.prepare(`INSERT INTO domain_registered (domain, registered_at, looked_at) VALUES (?, ?, ?) ON CONFLICT(domain) DO NOTHING`).bind(d, at, t)
  )
    .run()
    .catch(() => null);
  return at;
}

// ---------- Reading and writing ----------

const CF = "https://api.cloudflare.com/client/v4";
type CfOut<T> = { ok: true; result: T } | { ok: false; status: number; error: string };

/** Subrequests used (a cron run stops at its budget) */
export interface Spent {
  n: number;
}

async function cf<T>(token: string, method: string, path: string, body: unknown, spent: Spent): Promise<CfOut<T>> {
  spent.n++;
  try {
    const res = await fetch(CF + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000)
    });
    const j = (await res.json().catch(() => null)) as { success?: boolean; result?: T; errors?: { message?: string }[] } | null;
    if (!res.ok || !j?.success) return { ok: false, status: res.status, error: String(j?.errors?.[0]?.message || res.status).slice(0, 200) };
    return { ok: true, result: j.result as T };
  } catch {
    return { ok: false, status: 0, error: "Cloudflare didn't answer" };
  }
}

const NAMES = (d: string) => [d, `www.${d}`, `_dmarc.${d}`];

/** The zone's records at the domain, www and _dmarc, from Cloudflare (ours, before writing) */
async function zoneRecords(token: string, zoneId: string, d: string, spent: Spent): Promise<ZoneRecord[] | null> {
  const out: ZoneRecord[] = [];
  for (const name of NAMES(d)) {
    const r = await cf<{ id: string; type: string; name: string; content: string; priority?: number }[]>(token, "GET", `/zones/${encodeURIComponent(zoneId)}/dns_records?name=${encodeURIComponent(name)}&per_page=100`, undefined, spent);
    if (!r.ok) return null;
    for (const x of r.result) out.push({ id: x.id, type: String(x.type), name: String(x.name), content: String(x.content), ...(typeof x.priority === "number" ? { priority: x.priority } : {}) });
  }
  return out;
}

/** The same names as public DNS shows them (a zone not ours, and the views) */
async function publicRecords(d: string, spent: Spent): Promise<ZoneRecord[]> {
  const out: ZoneRecord[] = [];
  const types = { A: 1, CNAME: 5, MX: 15, TXT: 16, AAAA: 28 } as const;
  const ask = async (name: string, type: keyof typeof types) => {
    spent.n++;
    for (const a of (await doh(name, type))?.answers || []) {
      if (a.name !== name || a.type !== types[type]) continue;
      if (type === "MX") {
        const [p, h] = a.data.trim().split(/\s+/);
        out.push({ type, name, content: host(h || ""), priority: Number(p) });
      } else out.push({ type, name, content: a.data });
    }
  };
  for (const t of ["A", "AAAA", "MX", "TXT"] as const) await ask(d, t);
  await ask(`www.${d}`, "CNAME");
  if (!out.some((r) => r.name === `www.${d}`)) await ask(`www.${d}`, "A");
  await ask(`_dmarc.${d}`, "CNAME");
  if (!out.some((r) => r.name === `_dmarc.${d}`)) await ask(`_dmarc.${d}`, "TXT");
  return out;
}

/** The DMARC policy public DNS shows for the domain (a CNAME followed), "" none, null no answer */
async function dmarcSeen(d: string): Promise<string | null> {
  const r = await doh(`_dmarc.${d}`, "TXT");
  if (!r || (r.status !== 0 && r.status !== 3)) return null;
  return r.answers.filter((a) => a.type === 16).map((a) => txtContent(a.data)).find(isDmarc) ?? "";
}

export interface MailDnsResult {
  domain: string;
  ours: boolean;
  checks: MailCheck[];
  /** What we changed now */
  fixed: string[];
  /** Changes Cloudflare refused (tried again on the next run) */
  failed: string[];
  ask?: string;
  /** A record to fix that we don't write (the founder's provider, or their choice): what to add */
  hint?: string;
}

/** Check the email domain's records and, where its zone is ours and
 *  `write` (the default), put them right. write: false (the views): from
 *  public DNS only, no Cloudflare call, no RDAP lookup. force: the
 *  founder's own ask (DMARC written again). null: not one of the company's
 *  email domains (or failed). Never throws. */
export async function applyMailDns(
  env: Env,
  companyId: string,
  domain: string,
  opts: { write?: boolean; force?: boolean; now?: number; row?: MailDomainRow; spent?: Spent } = {}
): Promise<MailDnsResult | null> {
  const spent = opts.spent ?? { n: 0 };
  try {
    const d = host(domain);
    const write = opts.write !== false;
    const row = opts.row ?? (await getMailDomain(env.DB, companyId, d));
    if (!row || row.status === "failed" || !row.resend_domain_id) return null;
    const now = opts.now ?? Date.now();
    const set = (sql: string, ...v: unknown[]) => env.DB.prepare(`UPDATE mail_domain SET ${sql} WHERE company_id = ? AND domain = ?`).bind(...v, companyId, d).run();
    // The cron's cursor moves first: a domain that always fails doesn't hold up the rest
    if (write) await set(`mail_dns_checked_at = ?`, new Date(now).toISOString()).catch(() => null);
    const owner = await zoneOwner(env.DB, d).catch(() => null);
    const acct = owner && owner.companyId === companyId ? edgeAccount(env, owner.account) : null;
    let zoneId = acct ? owner!.zoneId : null;
    if (acct && !zoneId && write) {
      const z = await cf<{ id: string; name: string }[]>(acct.token, "GET", `/zones?name=${encodeURIComponent(d)}&per_page=5`, undefined, spent);
      zoneId = z.ok ? z.result.find((x) => host(x.name) === d)?.id ?? null : null;
    }
    const ours = !!acct && (!!zoneId || !write);
    const fromCf = ours && write;
    const records = fromCf ? await zoneRecords(acct!.token, zoneId!, d, spent) : await publicRecords(d, spent);
    if (!records) return { domain: d, ours, checks: [], fixed: [], failed: ["Cloudflare didn't answer: tried again later"] };
    // The value meant stays until the zone shows a DMARC TXT, ours or the founder's (a delete
    // that seemed to fail may have gone through); then it is never written over theirs
    if (fromCf && row.dmarc_pending && records.some((r) => host(r.name) === `_dmarc.${d}` && r.type.toUpperCase() === "TXT" && isDmarc(valueOf(r)))) {
      await set(`dmarc_pending = NULL`);
      row.dmarc_pending = null;
    }
    const move = await env.DB.prepare(`SELECT copied FROM dns_move WHERE zone = ? AND company_id = ? AND state = 'active'`)
      .bind(d, companyId)
      .first<{ copied: string | null }>()
      .catch(() => null);
    const copied = (() => {
      try {
        const list = JSON.parse(move?.copied || "[]");
        return Array.isArray(list) ? list.map(String) : [];
      } catch {
        return [];
      }
    })();
    const facts: MailDnsFacts = {
      domain: d,
      ours,
      copied,
      wanted: storedRecords(row),
      receiving: storedRecords(row).some((r) => isReceivingRecord(r, d)),
      records,
      dmarcSeen: await dmarcSeen(d),
      dmarcSetBefore: !!row.dmarc_set_at,
      dmarcPending: row.dmarc_pending ?? null,
      spfSetBefore: !!row.spf_set_at,
      force: !!opts.force,
      registeredAt: await knownRegisteredAt(env.DB, d, write, now),
      now
    };
    spent.n += write ? 2 : 1; // the DMARC lookup, RDAP
    let plan = planMailDns(facts);
    const fixed: string[] = [];
    const failed: string[] = [];
    if (fromCf && plan.fixes.length) {
      const zid = encodeURIComponent(zoneId!);
      const stopped = new Set<string>();
      for (const x of plan.fixes) {
        if (stopped.has(x.group) || stopped.has("all")) continue;
        // Cloudflare takes no TXT next to a CNAME: before the old host's goes, the value meant is kept for a retry
        if (x.group === "dmarc" && x.op === "delete") {
          const meant = plan.fixes.find((f) => f.group === "dmarc" && f.op === "create")?.content;
          if (meant) await set(`dmarc_pending = ?`, meant);
        }
        const body = { type: x.type, name: x.name, content: x.content, ttl: 1, comment: x.group === "dmarc" ? DMARC_COMMENT : `${OUR_COMMENT} mail` };
        const r: CfOut<unknown> =
          x.op === "create"
            ? await cf(acct!.token, "POST", `/zones/${zid}/dns_records`, body, spent)
            : x.id && x.op === "update"
              ? await cf(acct!.token, "PATCH", `/zones/${zid}/dns_records/${encodeURIComponent(x.id)}`, body, spent)
              : x.id
                ? await cf(acct!.token, "DELETE", `/zones/${zid}/dns_records/${encodeURIComponent(x.id)}`, undefined, spent)
                : { ok: false, status: 0, error: "no record id" };
        const line = `${x.op} ${x.type} ${x.name}${x.op === "delete" ? "" : ` ${x.content}`} (${x.why})`;
        if (r.ok) {
          fixed.push(line);
          if (x.group === "dmarc" && x.op === "create") await set(`dmarc_set_at = ?, dmarc_pending = NULL`, new Date(now).toISOString());
          if (x.group === "spf" && x.op === "update") await set(`spf_set_at = ?`, new Date(now).toISOString());
        } else {
          failed.push(`${line}: ${r.error}`);
          // The rest of its name waits for the next run (a delete that failed leaves the old one);
          // Cloudflare's rate limit or an outage: nothing more now
          stopped.add(r.status === 429 || r.status >= 500 || r.status === 0 ? "all" : x.group);
        }
      }
      if (fixed.length) console.log("mail dns fixed", fixed.length);
      // As it is now (our DMARC TXT is what public DNS will show); only after a change
      const after = fixed.length ? await zoneRecords(acct!.token, zoneId!, d, spent) : null;
      if (after) {
        const ourTxt = after.find((r) => host(r.name) === `_dmarc.${d}` && r.type.toUpperCase() === "TXT");
        const fresh = (await getMailDomain(env.DB, companyId, d)) ?? row;
        plan = planMailDns({ ...facts, records: after, dmarcSeen: ourTxt ? valueOf(ourTxt) : facts.dmarcSeen, dmarcSetBefore: !!fresh.dmarc_set_at, dmarcPending: fresh.dmarc_pending ?? null, spfSetBefore: !!fresh.spf_set_at });
      }
    }
    const ask = mailDnsAsk(d, plan.checks, ours);
    const hint = mailDnsHint(plan.checks);
    return { domain: d, ours, checks: plan.checks, fixed, failed, ...(ask ? { ask } : {}), ...(hint ? { hint } : {}) };
  } catch (e) {
    console.log("mail dns check failed", String(e).slice(0, 120));
    return null;
  }
}

/** Domains a run checks at most, and the subrequests (Cloudflare, DNS,
 *  RDAP) it may use: a run shares its invocation with other jobs */
export const MAIL_DNS_BATCH = 10;
export const MAIL_DNS_SUBREQUESTS = 100;

/** The cron: email domains in zones that are ours, put right. Every 15
 *  minutes those verified in the last 30 minutes; hourly (all) each other
 *  one once a day, those checked longest ago first (mail_dns_checked_at,
 *  the cursor), and every hour one left without its DMARC (dmarc_pending)
 *  first: MAIL_DNS_BATCH and MAIL_DNS_SUBREQUESTS a run, so the shared
 *  Cloudflare token is never asked much at once. */
export async function mailDnsTick(env: Env, opts: { all?: boolean; now?: number } = {}): Promise<number> {
  const now = opts.now ?? Date.now();
  const ours = `(EXISTS (SELECT 1 FROM domain_registration r WHERE r.domain = m.domain AND r.company_id = m.company_id AND r.state = 'registered' AND r.sandbox = 0)
         OR EXISTS (SELECT 1 FROM owned_zone o WHERE o.zone = m.domain AND o.company_id = m.company_id))`;
  const { results } = await (opts.all
    ? env.DB.prepare(
        `SELECT m.* FROM mail_domain m WHERE m.status = 'verified' AND m.resend_domain_id IS NOT NULL AND ${ours}
           AND (COALESCE(m.mail_dns_checked_at, '') < ?1 OR m.dmarc_pending IS NOT NULL)
         ORDER BY m.dmarc_pending IS NULL, COALESCE(m.mail_dns_checked_at, '') ASC LIMIT ${MAIL_DNS_BATCH}`
      ).bind(new Date(now - 20 * 3600_000).toISOString())
    : env.DB.prepare(
        `SELECT m.* FROM mail_domain m WHERE m.status = 'verified' AND m.resend_domain_id IS NOT NULL AND ${ours}
           AND m.verified_at > ?1 AND COALESCE(m.mail_dns_checked_at, '') < m.verified_at
         ORDER BY m.verified_at DESC LIMIT ${MAIL_DNS_BATCH}`
      ).bind(new Date(now - 30 * 60_000).toISOString())
  )
    .all<MailDomainRow>()
    .catch(() => ({ results: [] as MailDomainRow[] }));
  let n = 0;
  const spent: Spent = { n: 0 };
  for (const row of results || []) {
    // One domain uses up to ~14 (3 reads, 4 writes, 3 reads after, DNS, RDAP)
    if (spent.n + 14 > MAIL_DNS_SUBREQUESTS) break;
    const r = await applyMailDns(env, row.company_id, row.domain, { now, row, spent });
    n += r?.fixed.length || 0;
  }
  return n;
}
