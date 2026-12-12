// Move without downtime: an address that still serves a site elsewhere (it
// resolves, not to us) gets its Cloudflare for SaaS hostname and its
// certificate before the founder changes its record, so the switch is
// instant instead of a minute of errors while the certificate is made.
//
// 1. connectAppDomain (domain-setup.ts) sees the address served elsewhere
//    and connects it with move = 'waiting' (or startMove turns a pending
//    address into one): the Cloudflare hostname is made with TXT
//    certificate validation (domains.ts createCustomHostname).
// 2. Step 1 for the founder (moveRecords): the certificate's record, a
//    CNAME _acme-challenge.<address> to Cloudflare (delegated DCV: made
//    once, its value never changes, and Cloudflare renews the certificate
//    through it by itself), and the hostname's pre-validation TXT
//    _cf-custom-hostname.<address>. On a domain whose DNS is at Cloudflare
//    Cloudflare can't pre-validate the hostname ("the hostname is using
//    Cloudflare"): only the CNAME then, and the hostname activates at the
//    switch, within seconds, because we ask Cloudflare to check it at once.
//    Connect with Cloudflare adds these records itself.
// 3. We show each record as seen in DNS and when the certificate (and,
//    off Cloudflare, the hostname) is ready; while waiting, a record seen
//    but not yet checked by Cloudflare makes us ask Cloudflare to check now
//    (a no-change PATCH, at most every NUDGE_MS).
// 4. Step 2: the founder changes the address's record to ours. Until the
//    record reaches us the row's status is held at "pending" (heldStatus in
//    domains.ts): not live, no redirect from openpolsia.app, no "is live"
//    email; but served, so the first visitor after the switch gets the
//    site. Once DNS shows the record (advanceMove: the domain page, the AI's
//    tools and the 15-minute cron look), move = 'done', Cloudflare is asked
//    to check at once, and the address is live as usual.
// Skipped step 1 (the record changed before the certificate was there):
// advanceMove switches the certificate to HTTP validation, the usual flow.
// Renewals: Cloudflare renews through the delegated CNAME, or over HTTP
// while the address points to us; if a renewal waits for a TXT anyway, the
// hourly recheck switches it to HTTP (renewalFallback in domains.ts).
//
// Ownership is unchanged: the pre-validation TXT proves the zone's DNS to
// Cloudflare, not to us. The rules in domains.ts (needsOwnershipProof, the
// _openpolsia TXT, domain_history, other companies' claims) decide first,
// as for any address; nothing is made at Cloudflare before they pass.

import type { Env } from "../../platform/types";
import {
  MOVE_DONE,
  MOVE_WAITING,
  getDomainByHostname,
  patchCustomHostname,
  saveFromCloudflare,
  type CustomDomainRow,
} from "./domains";
import { cnameAt, hasTxt, servedElsewhere } from "./domain-dns";
import { reachesUsNow } from "./domain-reach";
import { nameField, PROVIDERS, targetValue, type ProviderKey, type RecordRow } from "./domain-guide";

/** Ask Cloudflare to check again at most this often per address. */
const NUDGE_MS = 20_000;

/** What domains.ts keeps from Cloudflare (verificationOf), as far as a move reads it. */
interface Stored {
  cf_status?: string | null;
  ssl_method?: string | null;
  ownership_verification?: { name?: string; value?: string } | null;
  validation_records?: { txt_name?: string; txt_value?: string }[];
  dcv_delegation_records?: { cname?: string; cname_target?: string }[];
  errors?: string[];
}

export function storedVerification(v: string | null | undefined): Stored {
  try {
    const o = v ? JSON.parse(v) : {};
    return o && typeof o === "object" ? (o as Stored) : {};
  } catch {
    return {};
  }
}

const clean = (s: unknown) => String(s ?? "").trim().toLowerCase().replace(/\.$/, "");
const DNS_NAME = /^[a-z0-9_]([a-z0-9_-]{0,62})(\.[a-z0-9_]([a-z0-9_-]{0,62}))*$/;
const TOKEN = /^[A-Za-z0-9_.:=+/-]{1,255}$/;

/** Cloudflare can't pre-validate this hostname (its DNS is at Cloudflare):
 *  it activates when its record points to us. */
export function onCloudflareDns(provider: string | null | undefined, v: Stored): boolean {
  return provider === "cloudflare" || (v.errors || []).some((e) => /using Cloudflare and cannot be activated/i.test(String(e)));
}

/** One record of step 1. */
export interface MoveRecord {
  type: "CNAME" | "TXT";
  fqdn: string;
  value: string;
  /** certificate: _acme-challenge; hostname: _cf-custom-hostname */
  for: "certificate" | "hostname";
}

/** Step 1's records, from what Cloudflare gave for `hostname` (only names
 *  under the hostname itself, and plain values: they are shown and, by
 *  Connect with Cloudflare, written). Empty until Cloudflare has them. */
export function moveRecords(hostname: string, v: Stored, cfDns: boolean): MoveRecord[] {
  const h = clean(hostname);
  const under = (n: string, label: string) => n === `${label}.${h}` && DNS_NAME.test(n);
  const out: MoveRecord[] = [];
  const d = (v.dcv_delegation_records || []).find((x) => under(clean(x?.cname), "_acme-challenge") && DNS_NAME.test(clean(x?.cname_target)));
  if (d) out.push({ type: "CNAME", fqdn: clean(d.cname), value: clean(d.cname_target), for: "certificate" });
  else {
    const t = (v.validation_records || []).find((x) => under(clean(x?.txt_name), "_acme-challenge") && TOKEN.test(String(x?.txt_value || "")));
    if (t) out.push({ type: "TXT", fqdn: clean(t.txt_name), value: String(t.txt_value), for: "certificate" });
  }
  const o = v.ownership_verification;
  if (!cfDns && o && under(clean(o.name), "_cf-custom-hostname") && TOKEN.test(String(o.value || ""))) {
    out.push({ type: "TXT", fqdn: clean(o.name), value: String(o.value), for: "hostname" });
  }
  return out;
}

/** Which of step 1's records DNS shows now (fqdn -> seen). */
export async function seenRecords(records: MoveRecord[]): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  await Promise.all(
    records.map(async (r) => {
      out[r.fqdn] = r.type === "CNAME" ? (await cnameAt(r.fqdn)) === r.value : await hasTxt(r.fqdn, r.value);
    })
  );
  return out;
}

/** The address's move as the domain page, the share page and the AI show it. */
export interface MoveView {
  /** records: step 1 (add the records); switch: step 2 (change the record) */
  step: "records" | "switch";
  records: (RecordRow & { seen: boolean | null })[];
  /** The certificate is made */
  certReady: boolean;
  /** The hostname is pre-validated (off Cloudflare) */
  hostReady: boolean;
  /** The domain's DNS is at Cloudflare: the hostname activates at the switch, within seconds */
  cloudflareDns: boolean;
  /** Step 2: the records to change (the address, and its bare domain when it moves too) */
  changes: RecordRow[];
}

/** A row that may move: the address (custom_domain) or its bare domain (domain_alias). */
type MoveRow = Pick<CustomDomainRow, "hostname" | "verification" | "ssl_status" | "move">;

/** The move of an address that waits for its switch (with its bare domain
 *  when that waits too), or null. `seen`: what DNS showed (seenRecords). */
export function moveView(
  row: MoveRow & { zone?: string | null; provider?: string | null },
  bare?: MoveRow | null,
  seen?: Record<string, boolean> | null
): MoveView | null {
  const moving = [row, bare].filter((r): r is MoveRow => !!r && r.move === MOVE_WAITING);
  if (!moving.length) return null;
  const p = PROVIDERS[(row.provider as ProviderKey) || "other"] || PROVIDERS.other;
  const zone = row.zone || row.hostname;
  const out: MoveView = { step: "switch", records: [], certReady: true, hostReady: true, cloudflareDns: false, changes: [] };
  for (const r of moving) {
    const v = storedVerification(r.verification);
    const cfDns = onCloudflareDns(row.provider, v);
    out.cloudflareDns ||= cfDns;
    for (const m of moveRecords(r.hostname, v, cfDns)) {
      out.records.push({
        type: m.type,
        name: nameField(m.fqdn, zone, p),
        value: m.type === "CNAME" && p.valueDot ? m.value + "." : m.value,
        fqdn: m.fqdn,
        seen: seen && m.fqdn in seen ? !!seen[m.fqdn] : null,
      });
    }
    const certReady = r.ssl_status === "active";
    const hostReady = cfDns || v.cf_status === "active";
    out.certReady &&= certReady;
    out.hostReady &&= hostReady;
    if (!certReady || !hostReady) out.step = "records";
    const apex = r.hostname === zone;
    out.changes.push({ type: apex ? p.apexType || "ALIAS" : "CNAME", name: nameField(r.hostname, zone, p), value: targetValue(p), fqdn: r.hostname });
  }
  if (out.cloudflareDns) out.hostReady = false;
  return out;
}

/** The move as plain text (the AI, the share page's copy). */
export function moveText(hostname: string, m: MoveView, labels: { type: string; name: string; value: string }, proxy: boolean): string {
  const row = (r: RecordRow) => `   ${labels.type}: ${r.type} | ${labels.name}: ${r.name} | ${labels.value}: ${r.value}${proxy ? " | Proxy status: DNS only" : ""}`;
  const lines = [`Move ${hostname} without downtime`, "", "1. Add these records. The site keeps running where it is."];
  for (const r of m.records) lines.push(row(r) + (r.seen === true ? "  (seen)" : r.seen === false ? "  (not seen yet)" : ""));
  // Just made: Cloudflare gives the records within a minute
  if (!m.records.length) lines.push("   Cloudflare is preparing them: check again in a minute.");
  lines.push(`   Certificate: ${m.certReady ? "ready" : "being made"}.${m.cloudflareDns ? "" : ` Address: ${m.hostReady ? "ready" : "waiting for the TXT record"}.`}`);
  if (m.step === "records") lines.push("   Nothing to keep up? Skip to step 2.");
  lines.push("", `2. ${m.step === "switch" ? "Now" : "Then"} change ${m.changes.length > 1 ? "these records" : "the record"} to:`, ...m.changes.map(row), `   ${m.cloudflareDns ? "Live within seconds." : "Live at once."}`);
  return lines.join("\n");
}

/** `hostname` serves a site elsewhere now (so a move without downtime fits). */
export function servesElsewhere(hostname: string): Promise<boolean> {
  return servedElsewhere(hostname);
}

/** Turn a connected address that isn't live yet into a move: its
 *  certificate is made with TXT validation from now on. Not for one that
 *  is live, already moving, or whose record reaches us. */
export async function startMove(env: Env, row: CustomDomainRow): Promise<CustomDomainRow> {
  if (row.move || row.active_at) return row;
  const claimed = await env.DB.prepare(`UPDATE custom_domain SET move = ? WHERE hostname = ? AND move IS NULL AND active_at IS NULL`)
    .bind(MOVE_WAITING, row.hostname)
    .run();
  if (!claimed.meta.changes) return row;
  const moving = { ...row, move: MOVE_WAITING };
  if (row.cf_id) {
    const r = await patchCustomHostname(env, row.cf_id, "txt");
    if (r.ok) await saveFromCloudflare(env, moving, r.result);
  }
  return (await getDomainByHostname(env, row.hostname)) || moving;
}

/** The last time we asked Cloudflare to check this address (per isolate:
 *  only a limit, not state). */
const nudged = new Map<string, number>();
export function mayNudge(hostname: string): boolean {
  const last = nudged.get(hostname) || 0;
  if (Date.now() - last < NUDGE_MS) return false;
  nudged.set(hostname, Date.now());
  if (nudged.size > 2000) nudged.clear();
  return true;
}

/** Move a waiting row forward. `reaches`: DNS shows the address's record
 *  pointing to us now (the caller looked; undefined: look here).
 *  - Switched: move = 'done', no longer held, and Cloudflare is asked to
 *    check at once (on Cloudflare DNS that activates the hostname; a
 *    certificate that isn't there yet goes to HTTP validation).
 *  - Switched but Cloudflare still pending (an earlier ask came too soon):
 *    asked again, at most every NUDGE_MS.
 *  - Not switched, step 1's records seen but Cloudflare not done with
 *    them: asked to check now, at most every NUDGE_MS.
 *  Returns the fresh row. */
export async function advanceMove(env: Env, row: CustomDomainRow & { provider?: string | null }, opts: { reaches?: boolean; seen?: Record<string, boolean> | null } = {}): Promise<CustomDomainRow> {
  if (!row.cf_id) return row;
  const v = storedVerification(row.verification);
  const save = async (r: Awaited<ReturnType<typeof patchCustomHostname>>, as: CustomDomainRow) => {
    if (r.ok) await saveFromCloudflare(env, as, r.result);
    return (await getDomainByHostname(env, row.hostname)) || as;
  };
  if (row.move === MOVE_DONE) {
    if (row.active_at || row.status !== "pending" || !mayNudge(row.hostname)) return row;
    return save(await patchCustomHostname(env, row.cf_id, row.ssl_status === "active" ? "txt" : "http"), row);
  }
  if (row.move !== MOVE_WAITING) return row;
  const reaches = opts.reaches ?? (await reachesUsNow(env, row)) === true;
  if (reaches) {
    const done = await env.DB.prepare(`UPDATE custom_domain SET move = ? WHERE hostname = ? AND move = ?`).bind(MOVE_DONE, row.hostname, MOVE_WAITING).run();
    const switched = { ...row, move: MOVE_DONE };
    if (!done.meta.changes) return (await getDomainByHostname(env, row.hostname)) || switched;
    nudged.set(row.hostname, Date.now());
    console.log("domain move switched");
    return save(await patchCustomHostname(env, row.cf_id, row.ssl_status === "active" ? "txt" : "http"), switched);
  }
  const cfDns = onCloudflareDns(row.provider, v);
  const waiting = row.ssl_status !== "active" || (!cfDns && v.cf_status !== "active");
  const seen = opts.seen || null;
  if (waiting && seen && Object.values(seen).some(Boolean) && mayNudge(row.hostname)) {
    return save(await patchCustomHostname(env, row.cf_id, "txt"), row);
  }
  return row;
}
