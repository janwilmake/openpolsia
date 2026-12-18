// What the dashboard did that no other MCP tool does (MCP only, step 7:
// research/mcp-only.md), for outside agents, with the dashboard routes'
// own checks and effects:
//
// - setAppEnabled: turn an app off and on again (apps.ts setDisabled). The
//   dashboard had no such button, only OpenPolsia's kill switch
//   (/apps/:id/disable, admin API): the founder turns off and on only what
//   they turned off themselves; an app OpenPolsia turned off stays off.
//   signOutUsers also signs everyone out of the app's customer login in one
//   environment (apps.ts signOutUsers: a new session key, app-auth.ts).
// - listRepos: the repos the dashboard's documents pane listed (GET /repos).
// - domainSteps: the domain page's steps and status of one domain, as text,
//   and as `progress` (domain-progress.ts) for the steps view (domain-app.ts)
//   (status route, domain-setup.ts and domain-guide.ts): its addresses, the
//   records to add, what DNS shows now, "*" and email on it; the Connect
//   with Cloudflare and share links.
// - setupDomain, removeDomain: the domain page's set-up (what the founder
//   ticked) and its Remove buttons (an address, the bare domain, "*").
// - setupMailDomain, mailDomainStatus, removeMailDomain: email on the
//   company's own domains (mail-domain-routes.ts; several per company, one
//   the default), each by its domain.
// - listMailRoutes, setMailRoute, removeMailRoute: where inbound mail to
//   each address on them goes (mail-routes.ts): inbox, forward or drop.
// - setReplyCopy: on an own domain that keeps its own mailbox, replies to
//   mail from one address also go to that address (mail.ts).
// Files (listFiles, fileLink, copyFile, deleteFile) are in mcp-files.ts.
//
// Email on an own domain needs the gate (a saved card with a monthly top-up
// or auto-recharge, or an old subscription still running), as the routes
// do (companyPassesGate); an own domain needs neither; reading a
// status works on any plan (the routes only don't refresh it then). Every
// tool works on this session's company only: rows of another company are
// never found. Each write is a note in the company chat (DASHBOARD_NOTES).
import { tool } from "ai";
import { z } from "zod/v4";
import { companyPassesGate } from "../platform/plan";
import { paywall, paywallError, type PaywallFeature } from "../platform/paywall";
import { addRecordCall, ownDns, ownDnsStatus } from "../capabilities/domains/domain-own-dns";
import { BOUGHT_SETTLE_MS, MAIN_APP, boughtHere, boughtSettling, cleanAppName, domainStatus, getAlias, getAppDomain, liveHere, otherAddress, previewHere, releaseAlias, setupDomain, shareToken, type DomainRow, type DomainStatus } from "../capabilities/domains/domain-setup";
import { diagnosisText, guideText } from "../capabilities/domains/domain-guide";
import { moveText } from "../capabilities/domains/domain-move";
import { releaseDomain } from "../capabilities/domains/domains";
import { companyWildcards, removeWildcard, wildcardStatus } from "../capabilities/domains/domain-wildcard";
import { catchallView, companyCatchalls, removeCatchall } from "../capabilities/domains/domain-catchall";
import { dnsMoveView, getDnsMove, startDnsMove } from "../capabilities/domains/domain-dns-move";
import { getDomain } from "tldts";
import { mxHosts } from "../capabilities/domains/domain-dns";
import { cloudflareConnectAvailable } from "../capabilities/domains/domain-cloudflare";
import { applyMailDns, knownRegisteredAt, type MailDnsResult } from "../capabilities/email/mail-dns";
import { checkMailDomain, createMailDomain, getMailDomain, listMailDomains, mailDomainCap, mailDomainView, mailRemoveOn, removeMailDomain, setDefaultMailDomain, setLocalPart, receivingPlanned, type MailDomainRow } from "../capabilities/email/mail-domain";
import { catchAllText, listMailRoutes, removeMailRoute, setMailRoute } from "../capabilities/email/mail-routes";
import { mailDomainOfHost, ownDomainAddress, replyCopyList, setReplyCopy, verifiedMailDomains } from "../capabilities/email/mail";
import { companyAddress } from "../platform/hosts";
import { companyBrand, linkSite } from "../platform/brand";
import { usesCloudflare } from "../capabilities/domains/domain-cloudflare";
import { companyReg, mailRecordsForBought, regView } from "../capabilities/domains/domain-sales";
import { applyMailRecords, mailZone } from "../capabilities/domains/domain-cloudflare";
import { edgeAccount, zoneOwner } from "../capabilities/domains/domain-catchall";
import { domainProgress, hostState, mailStartOf, platformProgress, type AddressFacts, type AddressState, type MailFacts, type ProgressRecord } from "../capabilities/domains/domain-progress";
import { probeDomain, type AddressProbe, type ProbeRow } from "../capabilities/domains/domain-probe";
import { mailTestStatus, startMailTest } from "../capabilities/email/mail-test";
import { listRepos, refreshRepos, repoPageUrl } from "../capabilities/git/repos";
import { mcpFileTools } from "./mcp-files";
import { noteValue } from "./mcp-tools";
import type { ToolContext } from "./tools/context";
import { searchRecordOf } from "../capabilities/analytics/gsc";
import type { Company } from "../platform/types";

/** The tools mcpDashboardTools makes (MCP_TOOL_NAMES in src/tools/index.ts). */
export const MCP_DASHBOARD_TOOLS = [
  "setAppEnabled",
  "listRepos",
  "domainSteps",
  "domainProbe",
  "setupDomain",
  "removeDomain",
  "setupMailDomain",
  "testMailDomain",
  "mailDomainStatus",
  "removeMailDomain",
  "listMailRoutes",
  "setMailRoute",
  "removeMailRoute",
  "setReplyCopy",
  "listFiles",
  "fileLink",
  "copyFile",
  "deleteFile"
] as const;

/** The chat note of each write here (mcp-tools.ts mcpWriteNote). */
export const DASHBOARD_NOTES: Record<string, (a: any, out: any) => string | null> = {
  setAppEnabled: (a, out) =>
    [out?.unchanged ? null : `turned ${noteValue(a.app)} ${a.enabled ? "back on" : "off"}`, out?.signOut?.signedOut ? `signed everyone out of ${noteValue(a.app)} (${out.signOut.signedOut})` : null].filter(Boolean).join("; ") || null,
  setupDomain: (a, out) => (a.env === "preview" && !a.firmkitDns ? `put the preview of ${noteValue(a.app)} on ${noteValue(a.domain)}` : `set up the domain ${noteValue(out?.zone || a.domain)} for ${noteValue(a.app)}`),
  removeDomain: (a, out) => (out?.removed ? `removed ${noteValue(out.removed)} (${String(out.what || "domain").slice(0, 20)})` : null),
  setupMailDomain: (a, out) =>
    out?.error
      ? null
      : out?.localPartChanged
        ? out.default
          ? `changed the company's email address to ${noteValue(out.address)}`
          : `changed the address on ${noteValue(out.domain)} to ${noteValue(out.address)}`
        : out?.madeDefault
          ? `made ${noteValue(out.domain)} the company's email domain (${noteValue(out.address)})`
          : `set up email on ${noteValue(a.domain)}`,
  removeMailDomain: (_a, out) => (out?.removed ? `removed email on ${noteValue(out.removed)}` : null),
  setMailRoute: (_a, out) => (out?.rule ? `set mail to ${noteValue(out.rule)} to ${noteValue(out.forwardTo ? `forward to ${out.forwardTo}` : out.action)}` : null),
  removeMailRoute: (_a, out) => (out?.removed ? `removed the mail rule of ${noteValue(out.removed)}` : null),
  setReplyCopy: (_a, out) => (out?.address ? (out.on ? `replies to mail from ${noteValue(out.address)} also go to that mailbox` : `replies to mail from ${noteValue(out.address)} go only to the company inbox`) : null),
  copyFile: (a, out) => (out?.copied && !out.unchanged ? `copied the ${out.copied.kind === "document" ? "document" : "file"} ${noteValue(a.from)} to ${noteValue(a.to)}` : null),
  deleteFile: (a, out) => `deleted the ${out?.kind === "document" ? "document" : "file"} ${noteValue(a.path)} (in the trash)`,
  // The tools the company AI had, now over MCP too
  restoreAppDb: (a) => `asked you to put the live database of ${noteValue(a.app)} back to before run ${noteValue(a.run, 12)} (a card)`,
  deleteRepo: (a) => `deleted the repo ${noteValue(a.repo)} (in the trash)`
};

/** The domain and email routes' rule (pricing.ts): an own domain for every
 *  company (companyFound); email on it behind the gate. refusal: the tool's
 *  answer, with its paywall (paywall.ts). */
async function mailGate(ctx: ToolContext): Promise<{ eligible: boolean; refusal: { error: string; paywall: PaywallFeature } }> {
  const company = await ctx.db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(ctx.companyId).first<{ user_id: string }>();
  const eligible = !!company && (await companyPassesGate(ctx.env!, ctx.companyId, company.user_id));
  return { eligible, refusal: paywallError("mail_domain") };
}

/** The company is still there (an own domain needs nothing more). */
async function companyFound(ctx: ToolContext): Promise<boolean> {
  return !!(await ctx.db.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?`).bind(ctx.companyId).first());
}
const NOT_FOUND = { error: "This company wasn't found." };

/** A domain as typed: lowercase, no scheme, path or trailing dot. "*." is
 *  kept (removeDomain tells "*" apart). */
function cleanDomain(input: unknown): string | null {
  const d = String(input ?? "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .split(/[/?#]/)[0]
    .replace(/:\d+$/, "")
    .replace(/\.$/, "");
  return /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) && d.length <= 253 ? d : null;
}

/** One address as the domain page shows it, in text. */
function addressView(s: DomainStatus, links: { cloudflare?: string; share?: string }) {
  return {
    app: s.app,
    env: s.env,
    hostname: s.hostname,
    live: s.live,
    status: s.live ? "live" : s.stageLabel,
    provider: s.provider.name,
    problem: s.problem || undefined,
    ...otherAddress(s, { hostname: s.bare.hostname, added: s.bare.added, live: s.bare.live, note: s.bare.note || undefined }),
    // Still serving a site elsewhere: move without downtime (records first, then the switch)
    steps: s.live ? undefined : s.move ? moveText(s.hostname, s.move, s.guide.labels, s.guide.proxy) : guideText(s.guide),
    dns: s.live || s.move || !s.diagnosis ? undefined : diagnosisText(s.diagnosis),
    connectWithCloudflare: links.cloudflare,
    shareLink: links.share
  };
}

async function stepsOf(ctx: ToolContext, input: unknown, share: boolean) {
  const env = ctx.env!;
  const d = cleanDomain(input);
  if (!d) return { error: "Give a domain, e.g. example.com or www.example.com." };
  const host = d.replace(/^\*\./, "");
  const eligible = await companyFound(ctx);
  const origin = ctx.mcp?.origin || "https://openpolsia.com";
  const cf = cloudflareConnectAvailable(env) && eligible;
  // Its addresses: the hostname itself, every address in the zone, or the
  // address that www or the bare domain redirects to
  const { results } = await ctx.db
    .prepare(`SELECT * FROM custom_domain WHERE company_id = ?1 AND (hostname = ?2 OR zone = ?2 OR hostname IN (SELECT primary_hostname FROM domain_alias WHERE hostname = ?2 AND company_id = ?1)) AND added_by IS NULL ORDER BY created_at`)
    .bind(ctx.companyId, host)
    .all<DomainRow>();
  // An app with several addresses: which one is its main address
  const { results: counts } = await ctx.db
    .prepare(
      `SELECT d.app_name, d.env, COUNT(*) AS n,
         (SELECT m.hostname FROM custom_domain m WHERE m.company_id = d.company_id AND m.app_name = d.app_name AND m.env = d.env AND m.added_by IS NULL ORDER BY COALESCE(m.is_primary, 0) DESC, m.created_at, m.hostname LIMIT 1) AS main
       FROM custom_domain d WHERE d.company_id = ? AND d.added_by IS NULL GROUP BY d.app_name, d.env`
    )
    .bind(ctx.companyId)
    .all<{ app_name: string; env: string; n: number; main: string }>();
  const mainOf = (r: DomainRow) => (counts || []).find((c) => c.app_name === r.app_name && c.env === r.env && c.n > 1)?.main;
  const addresses = [];
  // The same, for the steps view (domain-progress.ts)
  const facts: AddressFacts[] = [];
  // Each address observed now (domain-probe.ts): only the company's own rows
  const probeRows: ProbeRow[] = [];
  for (const row of results || []) {
    const s = await domainStatus(env, row, { refresh: eligible });
    if (!s) continue;
    const main = mainOf(row);
    const role = main ? { main: main === row.hostname } : {};
    const bought = await boughtHere(ctx.db, ctx.companyId, row);
    const fact: AddressFacts = { hostname: s.hostname, app: s.app, env: s.env, live: s.live, since: row.created_at, liveSince: row.active_at };
    facts.push(fact);
    // Each of its addresses as Cloudflare has it now: itself and the bare domain (or www) it redirects from
    const fresh = (await ctx.db.prepare(`SELECT * FROM custom_domain WHERE hostname = ?`).bind(row.hostname).first<DomainRow>()) || row;
    const alias = s.bare.added ? await getAlias(ctx.db, row.hostname).catch(() => null) : null;
    fact.hosts = [
      s.live ? { hostname: s.hostname, state: "done", kind: "live", todo: "live", ...(fresh.active_at ? { since: fresh.active_at } : {}) } : hostState({ ...fresh, hostname: s.hostname }),
      ...(alias ? [hostState(alias)] : [])
    ];
    probeRows.push(fresh, ...(alias ? [alias] : []));
    if (bought) {
      fact.boughtHere = true;
      if (!s.live) fact.settling = row.active_at ? "stopped" : Date.now() > Date.parse(bought.at) + BOUGHT_SETTLE_MS ? "late" : "wait";
      if (!s.live) fact.status = boughtSettling(s.hostname, bought.at, !!row.active_at);
      // Bought here: its records are ours, there are no steps for anyone
      const v = addressView(s, {});
      addresses.push({
        ...v,
        ...role,
        boughtHere: true,
        steps: undefined,
        dns: undefined,
        problem: undefined,
        status: s.live ? v.status : boughtSettling(s.hostname, bought.at, !!row.active_at),
        // (Not used: nothing is being set up)
        ...otherAddress(s, {
          hostname: s.bare.hostname,
          added: s.bare.added,
          live: s.bare.live,
          note: s.bare.live ? undefined : !s.bare.added ? s.bare.note || undefined : boughtSettling(s.bare.hostname || s.hostname, bought.at)
        })
      });
      continue;
    }
    // Its DNS is here (bought or moved here): no provider, no Connect with Cloudflare
    const now = (await ctx.db.prepare(`SELECT * FROM custom_domain WHERE hostname = ?`).bind(row.hostname).first<DomainRow>()) || row;
    const preview = s.live ? null : await previewHere(env, now);
    if (preview) {
      Object.assign(fact, { dnsHere: true, hereDone: HERE_DONE.has(preview.status) });
      addresses.push({ ...addressView(s, {}), ...role, dnsHere: true, ...preview, dns: undefined, problem: undefined });
      continue;
    }
    const v = addressView(s, {});
    const here = s.live ? null : await liveHere(env, now, v.steps || "");
    if (here) {
      Object.assign(fact, { dnsHere: true, hereDone: !!here.status });
      addresses.push({ ...v, ...role, dnsHere: true, ...here, ...(here.status ? { dns: undefined, problem: undefined } : {}) });
      continue;
    }
    const q = new URLSearchParams({ company: ctx.companyId, app: s.app, env: s.env, host: s.hostname });
    Object.assign(fact, {
      problem: s.problem,
      provider: s.provider.name,
      moving: !!s.move,
      records: recordRows(s),
      ...(s.live && s.bare.added && !s.bare.live && s.guide.apex?.records.length
        ? { bareRecords: s.guide.apex.records.map((r) => ({ type: r.type, name: r.name, value: r.value, ok: null })), bareHowTo: s.guide.apex.text }
        : {}),
      recordOk: !!s.diagnosis?.recordOk && s.verified,
      connectWithCloudflare: cf && !s.live && s.provider.key === "cloudflare" ? `${origin}/api/domains/cloudflare/start?${q}` : undefined
    });
    addresses.push({
      ...addressView(s, {
        cloudflare: cf && !s.live && s.provider.key === "cloudflare" ? `${origin}/api/domains/cloudflare/start?${q}` : undefined,
        share: share ? `${origin}/domain-steps/${await shareToken(ctx.db, row)}` : undefined
      }),
      ...role
    });
  }
  const zones = new Set([host, ...(results || []).map((r) => r.zone).filter((z): z is string => !!z)]);
  const wildcards = [];
  // Only "*" asked for, and the DNS is here
  let here = false;
  for (const w of (await companyWildcards(ctx.db, ctx.companyId)).filter((w) => zones.has(w.zone) || host.endsWith("." + w.zone))) {
    const s = await wildcardStatus(env, w, { refresh: eligible });
    const own = s.live ? null : await ownDns(env, { hostname: w.zone, company_id: ctx.companyId });
    here ||= !!own && !addresses.length;
    wildcards.push({
      name: s.name,
      live: s.live,
      status: s.live ? "live: setupDomain address puts apps on subdomains here" : s.verified ? "waiting for the record" : "waiting for the ownership record",
      records: s.live
        ? undefined
        : own
          ? s.records.map((r) => addRecordCall(w.zone, r.type, r.name, r.value.replace(/\.$/, "")))
          : s.records.map((r) => `${s.labels.type}: ${r.type} | ${s.labels.name}: ${r.name} | ${s.labels.value}: ${r.value}${s.proxy && r.type === "CNAME" ? " | Proxy status: DNS only" : ""}`)
    });
  }
  const m = (await listMailDomains(ctx.db, ctx.companyId)).find((r) => zones.has(r.domain) || host.endsWith("." + r.domain));
  const mail = m ? await mailView(ctx, m) : undefined;
  // Its mail records (mail-dns.ts), read only: DKIM, SPF, DMARC, MX, leftovers
  const mailDns = m && m.status === "verified" ? await applyMailDns(env, ctx.companyId, m.domain, { write: false, row: m }) : null;
  // The catch-all of the domain (domain-catchall.ts): every subdomain to one app
  const c = (await companyCatchalls(ctx.db, ctx.companyId)).filter((x) => zones.has(x.zone) || host.endsWith("." + x.zone)).map(catchallView)[0];
  const catchAll = c && { ...c, status: c.live ? `live: every subdomain of ${c.zone} (one level) goes to ${c.app}` : `not live yet${c.problem ? `: ${c.problem}` : ""} (we retry by ourselves)` };
  // Use Firmkit DNS (domain-dns-move.ts): the move of the domain's DNS here
  const moveRow = await getDnsMove(ctx.db, getDomain(host) || host);
  const dnsMove = moveRow && moveRow.company_id === ctx.companyId ? dnsMoveView(moveRow) : undefined;
  // Google Search Console (gsc.ts): the optional TXT record, when the domain's DNS is the founder's
  const googleSearch = addresses.length ? await searchRecordOf(ctx.db, ctx.companyId, [...zones]).catch(() => null) : null;
  if (!addresses.length && !wildcards.length && !mail && !catchAll && !dnsMove) {
    const { results: own } = await ctx.db.prepare(`SELECT hostname FROM custom_domain WHERE company_id = ? AND added_by IS NULL ORDER BY created_at`).bind(ctx.companyId).all<{ hostname: string }>();
    return {
      domain: host,
      connected: false,
      note: `${host} isn't connected to this company. setupDomain connects it.`,
      companyDomains: (own || []).map((r) => r.hostname)
    };
  }
  // What the internet shows now overrules what we stored: done only when seen working
  const zoneName = getDomain(host) || host;
  const probes = probeRows.length && eligible ? await probeDomain(env, ctx.companyId, zoneName, probeRows, { wildcard: wildcards.length || catchAll ? { created_at: null } : null }).catch(() => []) : [];
  for (const f of facts) f.hosts = f.hosts?.map((h) => observed(h, probes.find((p) => p.hostname === h.hostname)));
  // Sends but doesn't receive here: where its mail goes now
  const mx = m && m.status === "verified" && !mail?.receiving && !receivingPlanned(m) ? await mxHosts(m.domain).catch(() => null) : null;
  // Its latest round trip (mail-test.ts): what both test mails did
  const test = m && m.status === "verified" ? await mailTestStatus(ctx.db, ctx.sql, ctx.companyId, m.domain, Date.now(), mail?.receiving ? null : mx, m.verified_at).catch(() => null) : null;
  const mailFacts = mail ? { ...mailFactsOf(m!, mail, cf && origin, mailDns), ...(mx?.length ? { mx } : {}), ...(test ? { test: { state: test.state, ...(test.at ? { at: test.at } : {}), ...(test.state === "failed" ? { why: [test.out?.why, test.in?.why].filter(Boolean).join("; ") } : {}) } } : {}) } : null;
  const progress = await progressOf(ctx, { host, zone: zoneName, facts, mailRow: m ?? null, mailFacts, dnsMove: moveRow && moveRow.company_id === ctx.companyId ? moveRow : null });
  // Its DNS is ours (bought or moved here): we make the records, nobody goes to a provider
  const ours = progress.path === "bought" || progress.path === "moved";
  return {
    domain: host,
    progress,
    ...(probes.length ? { observed: probes } : {}),
    addresses,
    ...(wildcards.length ? { wildcard: wildcards } : {}),
    ...(catchAll ? { catchAll } : {}),
    ...(dnsMove ? { firmkitDns: dnsMove } : {}),
    ...(mail ? { email: mail } : {}),
    ...(googleSearch ? { googleSearch } : {}),
    note: ours
      ? "Its DNS is here: its records go in here (we make most; one the steps ask for, you add with setupDomain addRecord); progress says what is left and why. Never send the founder to a provider for it."
      : (addresses.some((a) => "boughtHere" in a) ? "An address with boughtHere: bought here, we manage its DNS: never ask the founder to change its records. Others: " : "") +
      (addresses.some((a) => "dnsHere" in a) ? "An address with dnsHere: the domain's DNS is here, its steps say what is left; nobody goes to a provider. Others: " : "") +
      (here || (addresses.length && addresses.every((a) => "dnsHere" in a || "boughtHere" in a))
        ? "Changes usually show within minutes."
        : "The founder (or whoever manages the domain) adds the records at the domain's provider; you can't. Changes usually show within minutes. " +
          "Connect with Cloudflare adds them in one click: the founder opens the link in the browser where they are signed in to OpenPolsia. " +
          (share ? "The share link shows only the steps (nothing about the company) to whoever manages the domain." : "share: true gives a link with only the steps, for whoever manages the domain."))
  };
}

// ---------- The steps view (domain-progress.ts) ----------

/** An address as the probe saw it now (domain-probe.ts). A probe that saw
 *  nothing (DNS unreadable, no certificate to read) leaves the stored state. */
function observed(h: AddressState, p: AddressProbe | undefined): AddressState {
  if (!p || (p.dns.verdict === "unknown" && p.certificate.state === "unknown")) return h;
  // Our own hostnames answer 522 from this worker: without Cloudflare's status (its API failed just now) the stored state stands
  if (p.certificate.state === "unknown" && p.https?.ourNetwork) return h;
  const kind: AddressState["kind"] =
    p.state === "done" ? "live" : p.state === "problem" ? "failed" : p.certificate.state === "pending" && (p.dns.verdict === "here" || p.dns.verdict === "proxied") ? "certificate" : "dns";
  return { hostname: h.hostname, state: p.state, kind, todo: p.todo, ...(h.since ? { since: h.since } : {}), checkedAt: p.checkedAt, ...(p.retryAfter ? { retryAfter: p.retryAfter } : {}) };
}

/** A preview's record here that is in place: only the certificate is left */
const HERE_DONE = new Set([ownDnsStatus({ hostname: "", zone: "", state: "there" }), ownDnsStatus({ hostname: "", zone: "", state: "catchall" })]);

/** The records the founder adds at their provider, each as DNS shows it now */
function recordRows(s: DomainStatus): ProgressRecord[] {
  return s.guide.table.map((r) => ({
    type: r.type,
    name: r.name,
    value: r.value,
    // The bare domain's (or www's) record by its own state: never ok only because the address is live
    ok: r.fqdn === s.bare.hostname ? s.bare.ok || (s.live ? null : false) : s.live ? true : r.type === "TXT" ? s.verified || null : r.fqdn === s.hostname ? (s.diagnosis ? s.diagnosis.recordOk : null) : null
  }));
}

function mailFactsOf(row: MailDomainRow, v: Awaited<ReturnType<typeof mailView>>, cfOrigin: string | false, dns: MailDnsResult | null = null): MailFacts {
  const status = v.status.startsWith("paused") ? "paused" : row.status;
  return {
    ...(dns?.checks.length ? { checks: dns.checks.map(({ key, name, state, todo, weFix }) => ({ key, name, state, todo, ...(weFix ? { weFix } : {}) })), dnsHere: dns.ours, ...(dns.ask ? { ask: dns.ask } : {}), ...(dns.hint ? { hint: dns.hint } : {}) } : {}),
    domain: v.domain,
    address: v.address,
    status,
    receiving: v.receiving,
    records: (v.records || []).map((r) => ({ type: r.type, name: r.name, value: r.value, ...(r.priority !== undefined ? { priority: r.priority } : {}), ok: r.ok })),
    since: row.created_at,
    verifiedAt: row.verified_at,
    receivingPlanned: receivingPlanned(row),
    ...(cfOrigin && status === "pending" && row.resend_domain_id ? { connectWithCloudflare: `${cfOrigin}/api/domains/cloudflare/mail-start?${new URLSearchParams({ company: row.company_id, domain: row.domain })}` } : {})
  };
}

/** The domain's steps: what domainSteps found, how the domain is set up
 *  (bought here, moved here, at a provider) and whether email can start. */
async function progressOf(
  ctx: ToolContext,
  o: { host: string; zone: string; facts: AddressFacts[]; mailRow: MailDomainRow | null; mailFacts: MailFacts | null; dnsMove: { state: string; name_servers: string; created_at?: string; activated_at?: string | null } | null }
) {
  const env = ctx.env!;
  const reg = await companyReg(ctx.db, ctx.companyId, o.zone).catch(() => null);
  const registration = reg && ["paid", "registering", "registered"].includes(reg.state) ? reg : null;
  const owner = await zoneOwner(ctx.db, o.zone).catch(() => null);
  const ns = (() => {
    try {
      return o.dnsMove ? (JSON.parse(o.dnsMove.name_servers) as string[]) : [];
    } catch {
      return [];
    }
  })();
  const base = {
    domain: o.zone,
    addresses: o.facts,
    registration: registration
      ? { state: registration.state, registeredAt: registration.registered_at, expiresAt: registration.expires_at, autoRenew: registration.auto_renew === null ? null : registration.auto_renew === 1, renewal: regView(registration).renewal, error: registration.error }
      : null,
    dnsMove: o.dnsMove ? { state: o.dnsMove.state, nameServers: ns, since: o.dnsMove.created_at, activeSince: o.dnsMove.activated_at } : null,
    zoneOurs: !!owner && owner.companyId === ctx.companyId,
    mail: o.mailFacts
  };
  const first = domainProgress(base);
  if (o.mailRow || !first.steps.some((x) => x.key === "mail")) return first;
  // No email on it yet: may it start (read only: only setupDomain connect starts it, autoMail)
  const company = await ctx.db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(ctx.companyId).first<{ user_id: string }>();
  const records = first.steps.find((x) => x.key === "records" || x.key === "nameservers" || x.key === "registration");
  const mailStart = await mailStartOf(env, {
    companyId: ctx.companyId,
    ownerId: company?.user_id ?? null,
    domain: o.zone,
    path: first.path,
    zoneActive: base.zoneOurs && (!o.dnsMove || o.dnsMove.state === "active"),
    // Moved here: when it was registered, as looked up once (never from this polled view)
    registeredAt: registration?.registered_at ?? (first.path === "moved" ? await knownRegisteredAt(ctx.db, o.zone) : null),
    siteRecordsDone: records?.state === "done"
  }).catch(() => null);
  return domainProgress({ ...base, mailStart });
}

/** The email records of a domain whose zone is the company's here: bought
 *  here (domain-sales.ts), or moved here or granted (the zone's account).
 *  null: its DNS isn't ours. Never over a record (planMailRecords). */
async function mailRecordsHere(env: NonNullable<ToolContext["env"]>, companyId: string, domain: string): Promise<{ done: boolean; left: number; error?: string } | null> {
  const bought = await mailRecordsForBought(env, companyId, domain);
  if (bought) return bought;
  const owner = await zoneOwner(env.DB, domain).catch(() => null);
  const acct = owner && owner.companyId === companyId ? edgeAccount(env, owner.account) : null;
  if (!acct) return null;
  const r = await applyMailRecords(env, acct.token, companyId, domain);
  return { done: r.code === "done", left: r.left, ...(r.error ? { error: r.error } : {}) };
}

/** Email on a domain, as setupEmail domain does once its checks passed
 *  (the gate): the email domain at the mail provider, and its records
 *  where the zone is ours. */
async function startMail(ctx: ToolContext, domain: string, localPart?: string, makeDefault?: boolean) {
  const d = cleanDomain(domain)?.replace(/^\*\./, "").replace(/^www\./, "");
  const r = await createMailDomain(ctx.env!, ctx.companyId, { domain, localPart });
  if (r.ok && makeDefault) await setDefaultMailDomain(ctx.db, ctx.companyId, r.row.domain);
  if (!r.ok) {
    // Another company's claim that never finished: proving the zone with Cloudflare takes it over
    if ("takeover" in r && r.takeover && d && cloudflareConnectAvailable(ctx.env!) && (await usesCloudflare(d))) {
      const q = new URLSearchParams({ company: ctx.companyId, domain: d, local: localPart || "" });
      return { error: r.error, takeover: `${ctx.mcp?.origin || "https://openpolsia.com"}/api/domains/cloudflare/mail-claim?${q}`, note: "The founder opens the takeover link in the browser where they are signed in to OpenPolsia." };
    }
    return { error: r.error };
  }
  // Its zone is ours (bought or moved here): the records are made now,
  // with its DMARC and SPF put right (mail-dns.ts)
  const here = await mailRecordsHere(ctx.env!, ctx.companyId, r.row.domain);
  const fresh = (await getMailDomain(ctx.db, ctx.companyId, r.row.domain)) || r.row;
  const dns = await applyMailDns(ctx.env!, ctx.companyId, fresh.domain, { row: fresh });
  const view = await mailView(ctx, fresh);
  const apps = (await appSenders(ctx))(view.domain);
  const young = dns?.checks.find((c) => c.key === "age" && c.state === "waiting");
  const more = { ...(dns?.fixed.length ? { alsoFixed: dns.fixed } : {}), ...(young ? { warning: `${young.todo}. Send what matters from the shared address until then (sendMail from).` } : {}) };
  if (here) return { ...view, apps, recordsAdded: here.done ? "all" : here.error || `${here.left} left`, ...more };
  return { ...view, apps, ...more };
}

/** setupEmail domain on a domain set up already: its records checked, and
 *  put right where its DNS is ours (Resend's missing ones, DMARC, SPF). The
 *  founder's own ask: our DMARC goes in again even after they removed it
 *  (force). emailSetupStatus only reads. */
async function fixMail(ctx: ToolContext, row: MailDomainRow) {
  const here = await mailRecordsHere(ctx.env!, ctx.companyId, row.domain);
  const dns = await applyMailDns(ctx.env!, ctx.companyId, row.domain, { force: true });
  const view = await mailView(ctx, (await getMailDomain(ctx.db, ctx.companyId, row.domain)) || row);
  return {
    ...view,
    apps: (await appSenders(ctx))(view.domain),
    ...(here && !here.done ? { recordsLeft: here.error || `${here.left} left` } : {}),
    ...(dns ? { mailRecords: dns.checks.map(({ name, state, todo, record }) => ({ name, state, todo, ...(record && !dns.ours && state === "fix" ? { record } : {}) })), ...(dns.fixed.length ? { fixed: dns.fixed } : {}), ...(dns.failed.length ? { failed: dns.failed } : {}) } : {}),
    note: dns?.ours ? "Its DNS is here: what could be put right was." : "Its DNS is at the founder's provider: they add or change each record marked fix there (you can't)."
  };
}

/** setupDomain connect on the website's domain: email starts by itself
 *  where its records are ours to add (bought here, or moved or granted
 *  here) and its nameservers really are ours now (mailZone, as the records
 *  need), when mailStartOf, checked now, says ready. null: not started,
 *  the mail step says why. Never throws: the connect succeeded either way. */
async function autoMail(ctx: ToolContext, zone: string): Promise<Record<string, unknown> | null> {
  try {
    const env = ctx.env!;
    if (await getMailDomain(ctx.db, ctx.companyId, zone)) return null;
    const owner = await zoneOwner(ctx.db, zone);
    const acct = owner && owner.companyId === ctx.companyId ? edgeAccount(env, owner.account) : null;
    if (!acct || !(await mailZone(acct.token, zone)).ok) return null;
    const reg = owner!.source === "registration" ? await companyReg(ctx.db, ctx.companyId, zone).catch(() => null) : null;
    const company = await ctx.db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(ctx.companyId).first<{ user_id: string }>();
    const s = await mailStartOf(env, {
      companyId: ctx.companyId,
      ownerId: company?.user_id ?? null,
      domain: zone,
      path: reg ? "bought" : "moved",
      zoneActive: true,
      registeredAt: reg?.registered_at ?? (await knownRegisteredAt(ctx.db, zone, true))
    });
    if (s.kind !== "ready" || !(await mailGate(ctx)).eligible) return null;
    const r = await startMail(ctx, zone);
    if ("error" in r) return { mailNotStarted: r.error, ...("takeover" in r ? { takeover: r.takeover, note: r.note } : {}) };
    if ("recordsAdded" in r && r.recordsAdded === "all") return { mailStarted: `email on ${zone} (${r.address})` };
    return { mailNotFinished: `Email on ${zone} is set up, but its records didn't all go in (${"recordsAdded" in r ? r.recordsAdded : "not here"}): emailSetupStatus shows them.` };
  } catch (e) {
    console.error("auto mail failed", String(e).slice(0, 200));
    return { mailNotStarted: "Email didn't start: ask again with setupEmail domain." };
  }
}

/** The address the company sends from when it asks for none: its own
 *  domain's once verified, else its brand address (<slug>@firmkit.cloud
 *  for a Firmkit company). */
async function ownDomainAddressOf(ctx: ToolContext): Promise<string> {
  return (await ownDomainAddress(ctx.db, ctx.companyId)) || companyAddress(ctx.companySlug, await companyBrand(ctx.db, ctx.companyId));
}

/** The live apps that send from each email domain (mail.ts appMailRows:
 *  an app sends from the verified email domain it is served from, else from
 *  the default), for setupEmail and emailSetupStatus: as the send path
 *  counts, the verified domains and the one shown (so a new one lists the
 *  apps it will take once verified). */
async function appSenders(ctx: ToolContext): Promise<(domain: string) => string[]> {
  const [verified, hosts] = await Promise.all([
    verifiedMailDomains(ctx.db, ctx.companyId).then((rows) => rows.map((r) => r.domain)),
    ctx.db
      .prepare(
        `SELECT hostname, COALESCE(app_name, 'site') AS app FROM custom_domain WHERE company_id = ? AND COALESCE(env, 'production') = 'production' AND status IN ('active', 'active_redeploying') AND added_by IS NULL LIMIT 200`
      )
      .bind(ctx.companyId)
      .all<{ hostname: string; app: string }>()
      .then((r) => r.results ?? [])
      .catch(() => [] as { hostname: string; app: string }[])
  ]);
  return (domain) => [...new Set(hosts.filter((h) => mailDomainOfHost(h.hostname, [...new Set([...verified, domain])]) === domain).map((h) => h.app))].sort();
}

async function mailView(ctx: ToolContext, row: MailDomainRow) {
  const v = await mailDomainView(row, ctx.companySlug, await mailRemoveOn(ctx.db, ctx.companyId));
  return {
    domain: v.domain,
    address: v.address,
    default: v.isDefault,
    status: v.removeOn
      ? `paused: no saved card with auto-recharge or a monthly top-up, so the company sends from its shared address; back within 15 minutes once the founder adds one on /billing, else removed on ${v.removeOn.slice(0, 10)}`
      : v.status === "verified"
        ? `verified: the company sends from any address at ${v.domain}${v.isDefault ? `, by default from ${v.address}` : ""}`
        : v.status === "pending"
          ? "waiting for the records"
          : "failed: set it up again",
    receiving: v.receiving,
    ...(v.receiving ? { catchAll: catchAllText(row) } : {}),
    provider: v.provider.name,
    records: v.status === "verified" ? undefined : v.records.map((r) => ({ ok: r.ok, purpose: r.purpose, type: r.type, name: r.name, value: r.value, ...(r.priority !== undefined ? { priority: r.priority } : {}), ...(r.note ? { note: r.note } : {}) })),
    giveUpAt: v.giveUpAt || undefined,
    checkedAt: v.checkedAt || undefined
  };
}

export function mcpDashboardTools(ctx: ToolContext) {
  const noEnv = { error: "This can't be changed from here." };
  return {
    setAppEnabled: tool({
      description:
        "Turn an app off (visitors see that it is off, its crons and payment keys stop; nothing is deleted) or back on. One OpenPolsia turned off stays off. signOutUsers signs everyone out of the app's customer login.",
      inputSchema: z.object({
        app: z.string().describe('App name ("site" is the website)'),
        enabled: z.boolean().describe("false: off; true: on"),
        signOutUsers: z.enum(["preview", "production"]).optional().describe("Also sign everyone out of the app in this environment")
      }),
      execute: async ({ app, enabled, signOutUsers }) => {
        if (!ctx.apps?.hasApp(app)) return { error: `No app named "${app}".` };
        const out = ctx.apps.setDisabled(app, !enabled, enabled ? undefined : "Turned off by the founder", "founder");
        if (out.error) return out;
        const signedOut = signOutUsers ? ctx.apps.signOutUsers(app, signOutUsers) : null;
        await ctx.apps.ownDomains(true).catch(() => null);
        ctx.onDataChange?.("app");
        return { app, enabled, ...(out.unchanged ? { unchanged: true, note: `It was already ${enabled ? "on" : "off"}.` } : {}), ...(signedOut ? { signOut: signedOut } : {}) };
      }
    }),

    listRepos: tool({
      description: "The company's repos: folder, last commit, public or private, and its page.",
      inputSchema: z.object({}),
      execute: async () => {
        const site = linkSite(ctx.mcp?.origin).brand.siteDomain;
        // What came in by git push or importRepo since the last read
        await refreshRepos(ctx);
        return {
          repos: listRepos(ctx.sql).map((r) => ({ ...r, page: repoPageUrl(ctx.companySlug, r.name, site) })),
          reposPage: repoPageUrl(ctx.companySlug, undefined, site)
        };
      }
    }),

    domainProbe: tool({
      description:
        "Each address of the domain (bare, www, \"*\") as the internet shows it now: public DNS next to the zone's own record when its DNS is here (a change still in caches isn't a wrong record), the certificate, HTTPS with each redirect. Each done (seen working), waiting or a problem, with the reason and retryAfter (seconds).",
      inputSchema: z.object({ domain: z.string().describe("e.g. example.com") }),
      execute: async ({ domain }) => {
        if (!ctx.env) return noEnv;
        const r = (await stepsOf(ctx, domain, false)) as Record<string, any>;
        if (r.error || r.connected === false) return r;
        return { domain: r.domain, waitingOn: r.progress?.waitingOn, observed: r.observed ?? [], ...(r.observed ? {} : { note: "Nothing could be observed just now (no address of this company on it, or DNS didn't answer): try again in a minute." }) };
      }
    }),

    testMailDomain: tool({
      description:
        "Test email on the company's own domain both ways, for real: one email from its default address to a test inbox of ours (SPF, DKIM and DMARC as a receiving server sees them, and whether they align with the domain), and one from us to that address (it must land in the company's inbox). Both take about a minute: call it again for the result (the latest test is shown, not sent again; again: true runs a new one once it has a result). At most 5 a day; uses one of the company's daily emails.",
      inputSchema: z.object({ domain: z.string().describe("e.g. example.com"), again: z.boolean().optional().describe("A new test, after the last one passed or failed") }),
      execute: async ({ domain, again }) => {
        if (!ctx.env) return noEnv;
        if (!(await companyFound(ctx))) return NOT_FOUND;
        return startMailTest(ctx.env, { ...ctx, resendApiKey: ctx.resendApiKey || "" }, domain, again === true);
      }
    }),

    domainSteps: tool({
      description:
        "A domain's steps in order (nameservers or records, website, email), each done, waiting on whom with the one thing to do, or a problem; the records to add; what DNS shows. With MCP apps the founder sees them as one live line. Without a domain: the company's addresses here. Use it after setupDomain.",
      inputSchema: z.object({
        domain: z.string().optional().describe("e.g. example.com; leave out when the company has one domain"),
        share: z.boolean().default(false).describe("Also a link with only the steps, for whoever manages the domain")
      }),
      execute: async ({ domain, share }) => {
        if (!ctx.env) return noEnv;
        if (domain) return stepsOf(ctx, domain, share);
        // No domain: the company's only one, else which ones it has
        const { results } = await ctx.db.prepare(`SELECT DISTINCT COALESCE(zone, hostname) AS d FROM custom_domain WHERE company_id = ? AND added_by IS NULL ORDER BY 1 LIMIT 20`).bind(ctx.companyId).all<{ d: string }>();
        const zones = (results || []).map((r) => r.d);
        if (zones.length === 1) return stepsOf(ctx, zones[0], share);
        if (zones.length) return { error: `Pass domain: one of ${zones.join(", ")}.` };
        // No own domain: its addresses here, nothing to set up (the steps view's "platform" path)
        const site = ctx.apps?.list(ctx.companySlug).find((a) => a.main)?.liveUrl ?? null;
        return { domain: null, note: "This company has no domain yet: setupDomain connects one.", progress: platformProgress({ website: site, mail: await ownDomainAddressOf(ctx) }) };
      }
    }),

    setupDomain: tool({
      description:
        'www, the bare domain, "*", email and a preview: a switch each. Answers with the domain\'s steps and the records the founder adds at their provider; domainSteps shows them to the founder, live. On the website\'s domain, email starts by itself (mailStarted) when its DNS is here, no mail runs elsewhere and the domain is over a day old; email false: never. More: readSkill start-my-business, file domains-and-email.md.',
      inputSchema: z.object({
        app: z.string().default(MAIN_APP).describe('App name ("site" is the website)'),
        domain: z.string().describe("e.g. example.com, or shop.example.com for an app"),
        env: z
          .enum(["production", "preview"])
          .default("production")
          .describe("production (default) or preview: the preview on exactly the subdomain in domain, nothing else"),
        www: z.boolean().default(true),
        bare: z.boolean().default(true).describe("example.com itself; with www, one redirects to the other"),
        preview: z.boolean().default(false).describe("Also the preview, on preview.example.com (preview-shop. for shop.)"),
        wildcard: z.boolean().default(false).describe('"*": apps on subdomains without a step for the founder'),
        email: z.boolean().optional().describe("Email on the domain (website only). Left out: it starts by itself where its DNS is here and nothing is in the way; false: never"),
        primary: z.boolean().default(false).describe("Make this the app's main address (default: only its first)"),
        firmkitDns: z
          .boolean()
          .default(false)
          .describe(
            "Alone: move the DNS of a domain registered elsewhere here; answers with 2 nameservers the founder sets at the registrar. Again: the status"
          )
      }),
      execute: async ({ app, domain, env: version, www, bare, preview, wildcard, email, primary, firmkitDns }) => {
        if (!ctx.env) return noEnv;
        if (!(await companyFound(ctx))) return NOT_FOUND;
        if (firmkitDns) {
          const m = await startDnsMove(ctx.env, ctx.companyId, domain, { actor: ctx.runBy || "chat" });
          if (!m.ok) return { error: m.error };
          const { ok: _ok, ...rest } = m;
          return rest;
        }
        const name = cleanAppName(app);
        if (!name) return { error: "Unknown app name." };
        if (name !== MAIN_APP && !ctx.apps?.hasApp(name)) return { error: `There is no app called ${name}.` };
        const r = await setupDomain(ctx.env, ctx.companyId, name, domain, { www, bare, preview, wildcard, email: email === true && name === MAIN_APP }, { primary, env: version });
        if (!r.ok) return { error: r.error };
        // Nothing set up because of a daily limit: an error, its reason first
        if (r.limited) return { error: `Nothing was set up: ${r.limited}`, zone: r.zone, ...(r.errors.length > 1 ? { notSetUp: r.errors } : {}) };
        await ctx.apps?.ownDomains(true).catch(() => null);
        ctx.onDataChange?.("app");
        // The website on the domain itself (or its www), email not turned off: it may start by itself
        const host = cleanDomain(domain);
        const mail = email === undefined && name === MAIN_APP && version !== "preview" && (host === r.zone || host === "www." + r.zone) ? await autoMail(ctx, r.zone) : null;
        return {
          zone: r.zone,
          ...(r.notice ? { notice: r.notice } : {}),
          ...(r.errors.length ? { notSetUp: r.errors } : {}),
          ...(mail || {}),
          ...(await stepsOf(ctx, version === "preview" ? domain : r.zone, false))
        };
      }
    }),

    removeDomain: tool({
      description:
        "At once, no trash; *.example.com also stops the catch-all.",
      inputSchema: z.object({ hostname: z.string().describe("www.example.com, example.com, or *.example.com") }),
      execute: async ({ hostname }) => {
        if (!ctx.env) return noEnv;
        const h = cleanDomain(hostname);
        if (!h) return { error: "Give the address, e.g. www.example.com or *.example.com." };
        const done = async (out: Record<string, unknown>) => {
          await ctx.apps?.ownDomains(true).catch(() => null);
          ctx.onDataChange?.("app");
          return out;
        };
        if (h.startsWith("*.")) {
          const zone = h.slice(2);
          // The catch-all (every subdomain to one app) and "*" (the AI's single subdomains): both go
          const catchall = (await companyCatchalls(ctx.db, ctx.companyId)).some((c) => c.zone === zone);
          const wildcard = (await companyWildcards(ctx.db, ctx.companyId)).some((w) => w.zone === zone);
          if (!catchall && !wildcard) return { error: `"*" (or a catch-all) isn't set up on ${zone} for this company.` };
          if (catchall) {
            const r = await removeCatchall(ctx.env, ctx.companyId, zone);
            if (!r.ok) return { error: r.error };
          }
          if (wildcard) await removeWildcard(ctx.db, ctx.companyId, zone);
          return done({ removed: h, what: catchall && wildcard ? 'catch-all and "*"' : catchall ? "catch-all" : '"*"', ...(catchall ? { note: `Subdomains of ${zone} no longer go to an app; addresses given to an app keep working.` } : {}) });
        }
        const row = await ctx.db.prepare(`SELECT * FROM custom_domain WHERE hostname = ? AND company_id = ?`).bind(h, ctx.companyId).first<DomainRow>();
        // One an app added for its users (app-user-domains.ts): the app removes it
        if (row?.added_by) return { error: `${h} is a domain one of the users of the app ${row.app_name} connected: that app removes it (Cloudflare's API, DELETE), or the user does in the app.` };
        if (row) {
          const r = await releaseDomain(ctx.env, row, false);
          if (!r.ok) return { error: "Couldn't remove the domain: " + r.error };
          const app = row.app_name || MAIN_APP;
          const main = await getAppDomain(ctx.db, ctx.companyId, app, row.env === "preview" ? "preview" : "production");
          const left = await ownDns(ctx.env, row);
          return done({
            removed: h,
            what: "address",
            app,
            env: row.env || "production",
            ...(main ? { mainAddress: main.hostname } : {}),
            ...(left?.state === "there" ? { note: `Its record stays in ${left.zone}'s DNS here: delete it too when nothing should answer there, or when the catch-all should (domainStatus records, setupDomain deleteRecord).` } : {})
          });
        }
        const alias = await ctx.db.prepare(`SELECT * FROM domain_alias WHERE hostname = ? AND company_id = ?`).bind(h, ctx.companyId).first<{ primary_hostname: string }>();
        if (alias) {
          const a = await getAlias(ctx.db, alias.primary_hostname);
          const r = a ? await releaseAlias(ctx.env, a, false) : { ok: true as const };
          if (!r.ok) return { error: "Couldn't remove the domain: " + r.error };
          return done({ removed: h, what: h.startsWith("www.") ? "www address" : "bare domain", stillUsed: alias.primary_hostname });
        }
        return { error: `${h} isn't one of this company's domains (domainSteps shows them).` };
      }
    }),

    setupMailDomain: tool({
      description:
        "Once the founder adds the records at their provider (emailSetupStatus checks; in DNS here they go in by themselves), the company sends and receives at every address there. A company can have several email domains. Each app sends from its own domain when it has one set up for mail, else from the default domain; set `from` for any other address. The first is the default unless only another app is on it; without a default the company sends from its shared address until makeDefault. apps: the live apps that send from it. Set up: localPart, makeDefault change it; neither: its records checked and, with its DNS here, put right (DMARC, SPF; emailSetupStatus only reads).",
      inputSchema: z.object({
        domain: z.string().describe("e.g. example.com"),
        localPart: z.string().optional().describe('The default address, before the @ (default "hello")'),
        makeDefault: z.boolean().optional().describe("Make it the default sending domain")
      }),
      execute: async ({ domain, localPart, makeDefault }) => {
        if (!ctx.env) return noEnv;
        const p = await mailGate(ctx);
        if (!p.eligible) return p.refusal;
        const d = cleanDomain(domain)?.replace(/^\*\./, "").replace(/^www\./, "");
        const mine = d ? await getMailDomain(ctx.db, ctx.companyId, d) : null;
        if (mine && mine.status !== "failed") {
          // Asked again: its records checked and put right (mail-dns.ts)
          if (localPart === undefined && !makeDefault) return fixMail(ctx, mine);
          if (localPart !== undefined) {
            const r = await setLocalPart(ctx.db, ctx.companyId, localPart, mine.domain);
            if (!r.ok) return { error: r.error };
          }
          if (makeDefault) {
            const r = await setDefaultMailDomain(ctx.db, ctx.companyId, mine.domain);
            if (!r.ok) return { error: r.error };
          }
          const now = (await getMailDomain(ctx.db, ctx.companyId, mine.domain))!;
          const view = await mailView(ctx, now);
          return { ...(localPart !== undefined ? { localPartChanged: true } : {}), ...(makeDefault ? { madeDefault: true } : {}), ...view, apps: (await appSenders(ctx))(view.domain) };
        }
        return startMail(ctx, domain, localPart, makeDefault);
      }
    }),

    mailDomainStatus: tool({
      description:
        "Each email domain: verified and receiving or not, each record the founder adds (ok or not), its default address, the live apps that send from it (apps), and the address mail goes out from by default.",
      inputSchema: z.object({ domain: z.string().optional().describe("One domain, e.g. example.com; leave out for all") }),
      execute: async ({ domain }) => {
        if (!ctx.env) return noEnv;
        const env = ctx.env;
        const want = domain ? cleanDomain(domain)?.replace(/^\*\./, "").replace(/^www\./, "") : null;
        const rows = want ? [await getMailDomain(ctx.db, ctx.companyId, want)].filter((r): r is MailDomainRow => !!r) : await listMailDomains(ctx.db, ctx.companyId);
        if (!rows.length) {
          return want
            ? { error: `${want} isn't one of this company's email domains (emailSetupStatus without a domain lists them).` }
            : { set: false, address: ctx.mailFrom || undefined, note: "No email domain yet: setupEmail domain sets one up (it needs a saved card with a monthly top-up or auto-recharge)." };
        }
        const eligible = await companyFound(ctx);
        const senders = await appSenders(ctx);
        const out = [];
        for (let row of rows.slice(0, 10)) {
          // At most every 20 seconds (the mail provider's rate limit is for the whole account)
          if (!row.last_checked_at || Date.now() - Date.parse(row.last_checked_at) > 20_000) row = (await checkMailDomain(env, row)) || row;
          const cf = eligible && row.status === "pending" && !!row.resend_domain_id && cloudflareConnectAvailable(env);
          const view = await mailView(ctx, row);
          // Why mail from it may land in spam: each mail record (mail-dns.ts), read only
          const dns = row.status === "verified" ? await applyMailDns(env, ctx.companyId, row.domain, { write: false, row }) : null;
          out.push({
            ...view,
            apps: senders(view.domain),
            ...(dns?.checks.length ? { mailRecords: dns.checks.map(({ name, state, todo, record }) => ({ name, state, todo, ...(record && state === "fix" ? { record } : {}) })), ...(dns.ask ? { ask: dns.ask } : {}), ...(dns.hint ? { hint: dns.hint } : {}) } : {}),
            ...(cf ? { connectWithCloudflare: `${ctx.mcp?.origin || "https://openpolsia.com"}/api/domains/cloudflare/mail-start?${new URLSearchParams({ company: ctx.companyId, domain: row.domain })}` } : {})
          });
        }
        const sendsFrom = await ownDomainAddressOf(ctx);
        // One domain: as before (its fields at the top)
        if (out.length === 1 && (want || rows.length === 1)) return { set: true, sendsFrom, ...out[0], ...(want ? {} : { most: mailDomainCap(env) }) };
        return { set: true, sendsFrom, domains: out, most: mailDomainCap(env) };
      }
    }),

    removeMailDomain: tool({
      description:
        "Stops email on one domain with its rules, at once; when it was the default, another takes over (the site's first), else the shared address.",
      inputSchema: z.object({ domain: z.string().optional().describe("e.g. example.com; needed when the company has more than one") }),
      execute: async ({ domain }) => {
        if (!ctx.env) return noEnv;
        const rows = await listMailDomains(ctx.db, ctx.companyId);
        if (!rows.length) return { error: "There is no email domain to remove." };
        const want = domain ? cleanDomain(domain)?.replace(/^\*\./, "").replace(/^www\./, "") : null;
        const row = want ? rows.find((r) => r.domain === want) : rows.length === 1 ? rows[0] : null;
        if (!row) return { error: want ? `${want} isn't one of this company's email domains (${rows.map((r) => r.domain).join(", ")}).` : `Say which domain: ${rows.map((r) => r.domain).join(", ")}.` };
        const r = await removeMailDomain(ctx.env, ctx.companyId, false, { domain: row.domain });
        return r.ok ? { removed: row.domain, sendsFrom: await ownDomainAddressOf(ctx) } : { error: r.error };
      }
    }),

    listMailRoutes: tool({
      description:
        "Where mail to each address goes (inbox, forward or drop), each domain's catch-all, and whether each forward address confirmed.",
      inputSchema: z.object({ domain: z.string().optional().describe("One domain; leave out for all") }),
      execute: async ({ domain }) => listMailRoutes(ctx.db, ctx.companyId, domain ? cleanDomain(domain)?.replace(/^www\./, "") : null)
    }),

    setMailRoute: tool({
      description:
        'inbox, forward (to an outside address once its owner confirms; at most 5 of them, 100 mails a day) or drop. "*": every address without a rule.',
      inputSchema: z.object({
        domain: z.string().describe("e.g. example.com"),
        address: z.string().describe('sales@example.com or sales; "*": every address without a rule'),
        action: z.enum(["inbox", "forward", "drop"]),
        forwardTo: z.string().optional().describe("With forward: the outside address")
      }),
      execute: async ({ domain, address, action, forwardTo }) => {
        if (!ctx.env) return noEnv;
        if (!(await companyFound(ctx))) return NOT_FOUND;
        const r = await setMailRoute(ctx.env, ctx.companyId, { domain, address, action, forwardTo });
        if (!r.ok) return { error: r.error };
        const { ok: _ok, ...rest } = r;
        return rest;
      }
    }),

    setReplyCopy: tool({
      description:
        "An address with its own mailbox elsewhere (Google Workspace, Microsoft 365): replies to its mail also go there. Off by default.",
      inputSchema: z.object({
        address: z.string().describe("The sending address, e.g. lisa@example.com"),
        on: z.boolean().describe("true: replies also go there; false: only the company inbox")
      }),
      execute: async ({ address, on }) => {
        if (!(await companyFound(ctx))) return NOT_FOUND;
        const r = setReplyCopy(ctx.sql, ctx.companySlug, await verifiedMailDomains(ctx.db, ctx.companyId), address, on, await companyBrand(ctx.db, ctx.companyId));
        return "error" in r ? r : { ...r, all: replyCopyList(ctx.sql) };
      }
    }),

    removeMailRoute: tool({
      description: 'Its mail follows the catch-all again ("*": the catch-all goes back to the inbox).',
      inputSchema: z.object({
        domain: z.string().describe("e.g. example.com"),
        address: z.string().describe('sales@example.com, sales, or "*"')
      }),
      execute: async ({ domain, address }) => {
        const r = await removeMailRoute(ctx.db, ctx.companyId, { domain, address });
        return r.ok ? { removed: r.removed } : { error: r.error };
      }
    }),

    ...mcpFileTools(ctx)
  };
}
