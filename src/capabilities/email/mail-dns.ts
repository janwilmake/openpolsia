// The right mail records of a company's email domain, in one place: what
// each one should be (planMailDns, pure), and putting them right where the
// domain's DNS is ours (applyMailDns). Resend's own records (DKIM, the send
// subdomain's SPF, the receiving MX) are made by planMailRecords
// (mail-domain.ts); this adds what makes mail from the domain arrive well,
// and takes away what the previous DNS host left behind.
//
// Each check is done, fix (with the record) or waiting:
//   dkim       Resend's DKIM record(s) verified (Resend says so)
//   spf        the send subdomain's SPF verified; the domain's own SPF: one
//              record, and when all its mail comes here (our MX only), no
//              mechanism of a host that no longer handles it
//   dmarc      one DMARC policy, the company's own
//   mx         mail comes here when it receives here; another host next
//              to ours is named
//   leftovers  records the previous DNS host left that we put right
//   age        registered less than NEW_DOMAIN_QUIET_MS ago: on spam lists
//
// What we write, and only in a zone that is ours (bought here, moved here
// and active, granted), only for a domain the company sends from here:
// - DMARC missing: ours, "v=DMARC1; p=none". No rua: we have no reader for
//   aggregate reports, and a founder's inbox full of XML helps nobody;
//   reports to a third party are worse. p=none is what Gmail and Yahoo ask
//   of senders; our mail passes DMARC by DKIM (d= the domain) either way.
// - DMARC the previous host's: copied in the DNS move (dns_move.copied) and
//   a CNAME out of the zone (mijndomein's dmarc-reject.mijndomein.nl: the
//   host's policy, its reports to the host's address). Replaced by ours,
//   at the strength it had (quarantine stays quarantine: never weaker).
// - Ours, p=none, later quarantine (DMARC_TIGHTEN): when all the domain's
//   mail is ours (our MX only, no other sender in its SPF) and aligned mail
//   has gone out from it for weeks.
// - The domain's SPF, copied in the move, when all its mail comes here:
//   without a mailbox host's include (MAILBOX_HOSTS; nobody has a mailbox
//   there any more), without "mx" (ours receives, it never sends), "a"
//   when the domain points at us (we don't send from it), "ptr"; other
//   senders (a newsletter tool's include, ip4) stay. Two SPF records (both
//   broken): one, when they were all copied.
// Never changed: anything added since the move or in a zone bought here
// (the founder's: a deliberate p=reject stays), and nothing at all in a
// zone that isn't ours (advice only: the record to add at the provider).
// Runs when email is set up (setupEmail domain, also asked again), when a
// DNS move turns active (dnsMoveTick), within 30 minutes of a domain's
// verification and daily (mailDnsTick); the views read it (write: false).
import type { Env } from "../../platform/types";
import { CNAME_TARGET, isCloudflareIp } from "../domains/domain-guide";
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
  comment?: string | null;
}

export type MailCheckKey = "dkim" | "spf" | "dmarc" | "mx" | "leftovers" | "age";
export interface MailCheck {
  key: MailCheckKey;
  name: string;
  state: "done" | "fix" | "waiting";
  todo: string;
  /** The record to add or change at the DNS provider (zones not ours) */
  record?: { type: string; name: string; value: string };
}
export interface MailFix {
  op: "create" | "update" | "delete";
  id?: string;
  type: string;
  name: string;
  content: string;
  why: string;
  /** From the previous DNS host */
  leftover?: boolean;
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
  /** The zone's records at the domain itself and at _dmarc */
  records: ZoneRecord[];
  /** The DMARC policy public DNS shows (through a CNAME too); null: no answer */
  dmarcSeen: string | null;
  /** Days since the domain was verified, and emails delivered from it in DMARC_TIGHTEN.days */
  verifiedDays?: number | null;
  delivered?: number;
  registeredAt?: string | null;
  now?: number;
}

/** Our records carry this comment at Cloudflare (planMailRecords' too) */
export const OUR_COMMENT = "OpenPolsia";
export const DMARC_COMMENT = `${OUR_COMMENT} mail: DMARC`;
/** Our p=none becomes quarantine after this long with this much delivered,
 *  when every sender of the domain is ours */
export const DMARC_TIGHTEN = { days: 30, delivered: 20 };

/** Mailbox hosts: their SPF include only lets their own mailboxes send.
 *  With our MX the domain's only one, nobody has a mailbox there. */
export const MAILBOX_HOSTS = [
  "google.com", "googlemail.com", "outlook.com", "zoho.com", "zoho.eu", "messagingengine.com", "protonmail.ch", "icloud.com", "yandex.net", "mailbox.org", "mxroute.com",
  "mijndomein.nl", "mijndomeinhosting.nl", "yourdomainprovider.net", "transip.email", "transip.nl", "hostnet.nl", "versio.nl", "antagonist.nl", "vimexx.nl", "strato.de", "strato.com",
  "one.com", "secureserver.net", "privateemail.com", "ovh.net", "kundenserver.de", "ionos.com", "1and1.com", "gandi.net", "hostinger.com", "infomaniak.ch", "hostpoint.ch"
];

const host = (s: string) => String(s || "").trim().toLowerCase().replace(/\.$/, "");
const under = (name: string, d: string) => name === d || name.endsWith("." + d);
const valueOf = (r: ZoneRecord) => (r.type.toUpperCase() === "TXT" ? txtContent(r.content) : host(r.content));
const isSpf = (r: ZoneRecord) => r.type.toUpperCase() === "TXT" && /^v=spf1(\s|$)/i.test(valueOf(r));
const isDmarc = (v: string) => /^v=DMARC1\s*(;|$)/i.test(v);

/** A record was copied in the DNS move: the previous host's, as it was */
export function wasCopied(r: ZoneRecord, copied: string[]): boolean {
  const base = `${r.type.toUpperCase()} ${host(r.name)} ${valueOf(r)}`;
  return copied.some((line) => line === base || line.startsWith(base + " "));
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
export const ourDmarc = (p = "none") => `v=DMARC1; p=${STRENGTH.includes(p) ? p : "none"}`;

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

/** An SPF value without what no longer sends: a mailbox host's include or
 *  redirect, "mx" (dropMx), "a" (dropA), "ptr"; "+all" and "?all" become
 *  "~all". dropped: what went. */
export function cleanSpf(value: string, o: { dropA: boolean; dropMx: boolean }): { value: string; dropped: string[] } {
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
    const gone =
      mech === "ptr" ||
      (mech === "mx" && !target && o.dropMx) ||
      (mech === "a" && !target && o.dropA) ||
      ((mech === "include" || mech === "redirect") && MAILBOX_HOSTS.some((d) => under(target, d)));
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
  const fix = (x: MailFix) => (f.ours ? fixes.push(x) : undefined);
  const leftovers: string[] = [];

  // DKIM, and the send subdomain's SPF: Resend checks them
  const dkim = f.wanted.filter((r) => r.purpose === "DKIM");
  const dkimOk = dkim.length > 0 && dkim.every((r) => r.status === "verified");
  checks.push(
    dkimOk
      ? { key: "dkim", name: "DKIM", state: "done", todo: `Every email is signed for ${d}` }
      : { key: "dkim", name: "DKIM", state: "fix", todo: "The DKIM record isn't verified yet", ...(dkim[0] ? { record: { type: dkim[0].type, name: dkim[0].fqdn, value: dkim[0].value } } : {}) }
  );

  // MX
  const ourMx = f.wanted.find((r) => isReceivingRecord(r, d));
  const mx = apex.filter((r) => r.type.toUpperCase() === "MX").map((r) => ({ r, host: host(r.content) }));
  const others = mx.filter((m) => !ourMx || m.host !== ourMx.value);
  const allOurs = f.receiving && !!ourMx && mx.length > 0 && others.length === 0;
  if (f.receiving && ourMx) {
    if (!mx.some((m) => m.host === ourMx.value)) checks.push({ key: "mx", name: "MX", state: "fix", todo: `Mail to ${d} doesn't come here: its MX record is missing`, record: { type: "MX", name: d, value: ourMx.value } });
    else if (others.length) checks.push({ key: "mx", name: "MX", state: "fix", todo: `${others.map((m) => m.host).join(", ")} also takes mail for ${d}: remove ${others.length === 1 ? "that MX record" : "those MX records"} so all of it comes here` });
    else checks.push({ key: "mx", name: "MX", state: "done", todo: `Mail to ${d} comes here` });
  } else {
    const hosts = mx.map((m) => m.host).filter((h) => h !== ".");
    checks.push({ key: "mx", name: "MX", state: "done", todo: hosts.length ? `Mail to ${d} goes to ${hosts.slice(0, 2).join(", ")}, not here; replies to the AI come back by Reply-To` : `${d} takes no mail; replies to the AI come back by Reply-To` });
  }

  // SPF: the send subdomain's (Resend), then the domain's own
  const sendSpf = f.wanted.filter((r) => r.purpose === "SPF");
  const sendOk = sendSpf.some((r) => r.status === "verified");
  const spf = apex.filter(isSpf);
  const pointsAtUs = (() => {
    const addr = apex.filter((r) => ["A", "AAAA", "CNAME"].includes(r.type.toUpperCase()));
    return addr.every((r) => (r.type.toUpperCase() === "CNAME" ? host(r.content) === CNAME_TARGET : isCloudflareIp(r.content)));
  })();
  let spfCheck: MailCheck = sendOk
    ? { key: "spf", name: "SPF", state: "done", todo: spf.length === 1 ? `${valueOf(spf[0])} (mail from here passes with send.${d})` : `Mail from here passes with send.${d}` }
    : { key: "spf", name: "SPF", state: "fix", todo: `send.${d}'s SPF record isn't verified yet`, ...(sendSpf[0] ? { record: { type: sendSpf[0].type, name: sendSpf[0].fqdn, value: sendSpf[0].value } } : {}) };
  if (sendOk && spf.length) {
    const copied = spf.every((r) => wasCopied(r, f.copied));
    // All the domain's mail comes here: the previous host's SPF goes
    const cleaned = allOurs && copied ? spf.map((r) => cleanSpf(valueOf(r), { dropA: pointsAtUs, dropMx: true })) : null;
    const merged = (() => {
      const vals = cleaned ? cleaned.map((c) => c.value) : spf.map((r) => valueOf(r));
      if (vals.length === 1) return vals[0];
      const mechs = [...new Set(vals.flatMap((v) => v.split(/\s+/).slice(1)).filter((m) => !/^[+~?-]?all$/i.test(m)))];
      const all = vals.some((v) => /(^|\s)-all$/i.test(v)) ? "-all" : "~all";
      return ["v=spf1", ...mechs, all].join(" ");
    })();
    const dropped = cleaned ? cleaned.flatMap((c) => c.dropped) : [];
    const change = spf.length > 1 || (cleaned && merged !== valueOf(spf[0]));
    if (change && (copied || !f.ours)) {
      const why = spf.length > 1 ? `${spf.length} SPF records at ${d} (receivers then trust none)` : `the previous host's ${dropped.join(" ")} (no mail of ${d} goes there now)`;
      spfCheck = { key: "spf", name: "SPF", state: "fix", todo: `One SPF record: ${merged} (${why})`, record: { type: "TXT", name: d, value: merged } };
      if (copied) {
        leftovers.push(`SPF ${dropped.length ? dropped.join(" ") : "records"}`);
        const [first, ...rest] = spf;
        fix({ op: "update", id: first.id, type: "TXT", name: d, content: merged, why, leftover: true });
        for (const r of rest) fix({ op: "delete", id: r.id, type: "TXT", name: d, content: valueOf(r), why, leftover: true });
      }
    } else if (spf.length > 1) {
      spfCheck = { key: "spf", name: "SPF", state: "fix", todo: `${spf.length} SPF records at ${d}: receivers then trust none. Make one: ${merged}`, record: { type: "TXT", name: d, value: merged } };
    }
  }
  checks.push(spfCheck);

  // DMARC
  const dm = at(dmarcName);
  const cname = dm.find((r) => r.type.toUpperCase() === "CNAME");
  const txts = dm.filter((r) => r.type.toUpperCase() === "TXT" && isDmarc(valueOf(r)));
  const create = (p: string, why: string, leftover = false) => fix({ op: "create", type: "TXT", name: dmarcName, content: ourDmarc(p), why, leftover });
  if (cname) {
    const target = host(cname.content);
    const seen = f.dmarcSeen && isDmarc(f.dmarcSeen) ? f.dmarcSeen : null;
    if (!under(target, d) && wasCopied(cname, f.copied)) {
      // The previous host's policy and reports: ours instead, as strict
      const p = policyOf(seen);
      leftovers.push(`DMARC → ${target}`);
      if (f.ours && f.dmarcSeen === null) checks.push({ key: "dmarc", name: "DMARC", state: "waiting", todo: `${dmarcName} points at ${target}, the previous host's: DNS didn't answer for it, checked again later` });
      else {
        checks.push({ key: "dmarc", name: "DMARC", state: "fix", todo: `${dmarcName} points at ${target}, the previous host's policy${seen && foreignReports(seen, d).length ? `, its reports go to ${foreignReports(seen, d).join(", ")}` : ""}: ours instead (p=${p})`, record: { type: "TXT", name: dmarcName, value: ourDmarc(p) } });
        fix({ op: "delete", id: cname.id, type: "CNAME", name: dmarcName, content: target, why: "the previous host's DMARC", leftover: true });
        create(p, "the previous host's DMARC", true);
      }
    } else {
      checks.push({ key: "dmarc", name: "DMARC", state: "done", todo: `${seen ? `p=${policyOf(seen)}` : "set"}, through ${target}` });
    }
  } else if (txts.length > 1) {
    checks.push({ key: "dmarc", name: "DMARC", state: "fix", todo: `${txts.length} DMARC records at ${dmarcName}: receivers then use none. Keep one.` });
  } else if (txts.length === 1) {
    const r = txts[0];
    const v = valueOf(r);
    const p = policyOf(v);
    // Ours: our comment and still our own value (an edit by the founder makes it theirs)
    const mine = String(r.comment || "").startsWith(OUR_COMMENT) && STRENGTH.some((x) => v.replace(/;\s*$/, "") === ourDmarc(x));
    const away = foreignReports(v, d);
    // Ours at p=none: quarantine once every sender is ours and mail has flowed
    const onlyUs = allOurs && spf.every((s) => cleanSpf(valueOf(s), { dropA: pointsAtUs, dropMx: true }).value.split(/\s+/).length <= 2);
    const tighten = mine && p === "none" && onlyUs && (f.verifiedDays ?? 0) >= DMARC_TIGHTEN.days && (f.delivered ?? 0) >= DMARC_TIGHTEN.delivered;
    if (tighten) {
      fix({ op: "update", id: r.id, type: "TXT", name: dmarcName, content: ourDmarc("quarantine"), why: `${DMARC_TIGHTEN.days} days of aligned mail, every sender ours` });
      checks.push({ key: "dmarc", name: "DMARC", state: "fix", todo: `p=none since ${DMARC_TIGHTEN.days}+ days, all of ${d}'s mail is ours: now quarantine` });
    } else {
      checks.push({
        key: "dmarc",
        name: "DMARC",
        state: "done",
        todo: `p=${p}${mine && p === "none" ? (onlyUs ? ` (quarantine after ${DMARC_TIGHTEN.days} days of mail)` : "") : ""}${away.length ? `; its reports go to ${away.join(", ")}` : ""}`
      });
    }
  } else {
    checks.push({ key: "dmarc", name: "DMARC", state: "fix", todo: `No DMARC policy at ${dmarcName}${f.ours ? ": we add one (p=none)" : ""}`, record: { type: "TXT", name: dmarcName, value: ourDmarc() } });
    create("none", "no DMARC policy");
  }

  // What the previous host left
  if (f.copied.length || leftovers.length)
    checks.push(leftovers.length ? { key: "leftovers", name: "Leftovers", state: "fix", todo: `From the previous DNS host: ${leftovers.join("; ")}` } : { key: "leftovers", name: "Leftovers", state: "done", todo: "None left from the previous DNS host" });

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

/** The one thing for the founder's AI: none when all is done. */
export function mailDnsAsk(domain: string, checks: MailCheck[], ours: boolean): string | undefined {
  const open = checks.find((c) => c.state === "fix");
  if (!open) return undefined;
  return ours ? `Fix the email records of ${domain}.` : undefined;
}

// ---------- Reading and writing ----------

const CF = "https://api.cloudflare.com/client/v4";

async function cf<T>(token: string, method: string, path: string, body?: unknown): Promise<{ ok: true; result: T } | { ok: false; error: string }> {
  try {
    const res = await fetch(CF + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000)
    });
    const j = (await res.json().catch(() => null)) as { success?: boolean; result?: T; errors?: { message?: string }[] } | null;
    if (!res.ok || !j?.success) return { ok: false, error: String(j?.errors?.[0]?.message || res.status).slice(0, 200) };
    return { ok: true, result: j.result as T };
  } catch {
    return { ok: false, error: "Cloudflare didn't answer" };
  }
}

/** The zone's records at `names`, from Cloudflare (ours) */
async function zoneRecords(token: string, zoneId: string, names: string[]): Promise<ZoneRecord[] | null> {
  const out: ZoneRecord[] = [];
  for (const name of names) {
    const r = await cf<{ id: string; type: string; name: string; content: string; priority?: number; comment?: string | null }[]>(token, "GET", `/zones/${encodeURIComponent(zoneId)}/dns_records?name=${encodeURIComponent(name)}&per_page=100`);
    if (!r.ok) return null;
    for (const x of r.result) out.push({ id: x.id, type: String(x.type), name: String(x.name), content: String(x.content), ...(typeof x.priority === "number" ? { priority: x.priority } : {}), comment: x.comment ?? null });
  }
  return out;
}

/** The same names as public DNS shows them (a zone not ours) */
async function publicRecords(d: string): Promise<ZoneRecord[]> {
  const out: ZoneRecord[] = [];
  const types = { A: 1, CNAME: 5, MX: 15, TXT: 16, AAAA: 28 } as const;
  const ask = async (name: string, type: keyof typeof types) => {
    for (const a of (await doh(name, type))?.answers || []) {
      if (a.name !== name || a.type !== types[type]) continue;
      if (type === "MX") {
        const [p, h] = a.data.trim().split(/\s+/);
        out.push({ type, name, content: host(h || ""), priority: Number(p) });
      } else out.push({ type, name, content: a.data });
    }
  };
  for (const t of ["A", "AAAA", "MX", "TXT"] as const) await ask(d, t);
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
  /** Changes Cloudflare refused */
  failed: string[];
  ask?: string;
}

/** Check the email domain's records and, where its zone is ours and
 *  `write` (the default), put them right. null: not one of the company's
 *  email domains (or failed). Never throws. */
export async function applyMailDns(env: Env, companyId: string, domain: string, opts: { write?: boolean; now?: number; row?: MailDomainRow } = {}): Promise<MailDnsResult | null> {
  try {
    const d = host(domain);
    const row = opts.row ?? (await getMailDomain(env.DB, companyId, d));
    if (!row || row.status === "failed" || !row.resend_domain_id) return null;
    const now = opts.now ?? Date.now();
    const owner = await zoneOwner(env.DB, d).catch(() => null);
    const acct = owner && owner.companyId === companyId ? edgeAccount(env, owner.account) : null;
    let zoneId = acct ? owner!.zoneId : null;
    if (acct && !zoneId) {
      const z = await cf<{ id: string; name: string }[]>(acct.token, "GET", `/zones?name=${encodeURIComponent(d)}&per_page=5`);
      zoneId = z.ok ? z.result.find((x) => host(x.name) === d)?.id ?? null : null;
    }
    const ours = !!(acct && zoneId);
    const records = ours ? await zoneRecords(acct!.token, zoneId!, [d, `_dmarc.${d}`]) : await publicRecords(d);
    if (!records) return { domain: d, ours, checks: [], fixed: [], failed: ["Cloudflare didn't answer: try again in a minute"] };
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
    const reg = await env.DB.prepare(`SELECT registered_at FROM domain_registration WHERE domain = ? AND state = 'registered' AND sandbox = 0 LIMIT 1`)
      .bind(d)
      .first<{ registered_at: string | null }>()
      .catch(() => null);
    const born = reg?.registered_at ?? (row.status === "verified" && row.verified_at && now - Date.parse(row.verified_at) > 7 * 86_400_000 ? null : await registeredAt(d));
    const since = new Date(now - DMARC_TIGHTEN.days * 86_400_000).toISOString().slice(0, 10);
    const sent = await env.DB.prepare(`SELECT SUM(delivered) AS n FROM mail_record_day WHERE company_id = ? AND domain = ? AND day >= ?`)
      .bind(companyId, d, since)
      .first<{ n: number | null }>()
      .catch(() => null);
    const facts: MailDnsFacts = {
      domain: d,
      ours,
      copied,
      wanted: storedRecords(row),
      receiving: storedRecords(row).some((r) => isReceivingRecord(r, d)),
      records,
      dmarcSeen: await dmarcSeen(d),
      verifiedDays: row.verified_at ? Math.floor((now - Date.parse(row.verified_at)) / 86_400_000) : null,
      delivered: sent?.n ?? 0,
      registeredAt: born,
      now
    };
    let plan = planMailDns(facts);
    const fixed: string[] = [];
    const failed: string[] = [];
    if (ours && opts.write !== false && plan.fixes.length) {
      const zid = encodeURIComponent(zoneId!);
      for (const x of plan.fixes) {
        const body = { type: x.type, name: x.name, content: x.content, ttl: 1, comment: x.name.startsWith("_dmarc.") ? DMARC_COMMENT : `${OUR_COMMENT} mail` };
        const r =
          x.op === "create"
            ? await cf(acct!.token, "POST", `/zones/${zid}/dns_records`, body)
            : x.op === "update" && x.id
              ? await cf(acct!.token, "PATCH", `/zones/${zid}/dns_records/${encodeURIComponent(x.id)}`, body)
              : x.op === "delete" && x.id
                ? await cf(acct!.token, "DELETE", `/zones/${zid}/dns_records/${encodeURIComponent(x.id)}`)
                : ({ ok: false, error: "no record id" } as const);
        const line = `${x.op} ${x.type} ${x.name}${x.op === "delete" ? "" : ` ${x.content}`} (${x.why})`;
        if (r.ok) fixed.push(line);
        else {
          failed.push(`${line}: ${r.error}`);
          // A delete that failed leaves the old one: nothing more for this name
          if (x.op === "delete") break;
        }
      }
      if (fixed.length) console.log("mail dns fixed", fixed.length);
      // As it is now (our DMARC TXT is what public DNS will show)
      const after = await zoneRecords(acct!.token, zoneId!, [d, `_dmarc.${d}`]);
      const ourTxt = after?.find((r) => host(r.name) === `_dmarc.${d}` && r.type.toUpperCase() === "TXT");
      if (after) plan = planMailDns({ ...facts, records: after, dmarcSeen: ourTxt ? valueOf(ourTxt) : facts.dmarcSeen });
    }
    return { domain: d, ours, checks: plan.checks, fixed, failed, ...(mailDnsAsk(d, plan.checks, ours) ? { ask: mailDnsAsk(d, plan.checks, ours) } : {}) };
  } catch (e) {
    console.log("mail dns check failed", String(e).slice(0, 120));
    return null;
  }
}

/** The cron: email domains in zones that are ours, put right. Every 15
 *  minutes those verified in the last 30 minutes; daily (all) every
 *  verified one (a later fix, the step to quarantine). */
export async function mailDnsTick(env: Env, opts: { all?: boolean; now?: number } = {}): Promise<number> {
  const now = opts.now ?? Date.now();
  const { results } = await env.DB.prepare(
    `SELECT m.* FROM mail_domain m WHERE m.status = 'verified' AND m.resend_domain_id IS NOT NULL
       AND (EXISTS (SELECT 1 FROM domain_registration r WHERE r.domain = m.domain AND r.company_id = m.company_id AND r.state = 'registered' AND r.sandbox = 0)
         OR EXISTS (SELECT 1 FROM owned_zone o WHERE o.zone = m.domain AND o.company_id = m.company_id))
       ${opts.all ? "" : "AND m.verified_at > ?1"}
     ORDER BY m.verified_at DESC LIMIT ${opts.all ? 200 : 20}`
  )
    .bind(...(opts.all ? [] : [new Date(now - 30 * 60_000).toISOString()]))
    .all<MailDomainRow>()
    .catch(() => ({ results: [] as MailDomainRow[] }));
  let n = 0;
  for (const row of results || []) {
    const r = await applyMailDns(env, row.company_id, row.domain, { now, row });
    n += r?.fixed.length || 0;
  }
  return n;
}
