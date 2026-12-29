// The founder's domains over MCP: one account tool, domains, for the
// domains bought or imported here (domain-sales.ts, domain-admin.ts), across
// every company the founder owns (domain-manage.ts). The money (renewals on
// their card) and the registration are the owner's; an admin of the company
// may read and change its DNS records (adminDnsZone).
// Buying stays checkDomain (with a name) and the founder's click on the
// page; connecting an app stays setupDomain / removeDomain.
import { DNS_CHANGES_PER_DAY, reserveDailyLimit } from "../platform/caps";
import { isPaidCompany, paidCeiling, payLifts } from "../platform/paid-limits";
import type { Env } from "../platform/types";
import type { McpCallAnswer, McpToolDef } from "./mcp-tools";
import type { McpState } from "./mcp-account";
import { addRecord, dnsDetail, dnsOf, nextRenewalPriceCents, removeRecord, requestTransferOut, updateRecord, DOMAIN_SALES, type DnsBy, type DnsLine, type DnsRow } from "../capabilities/domains/domain-sales";
import { adminDnsZone, adminDnsZones, domainsPageUrl, listOwnerDomains, ownedDnsZone, ownedReg, ownerDnsZones, setDomainAutoRenew } from "../capabilities/domains/domain-manage";
import { runMoveTool } from "./mcp-move";
import { askRenewOff, renewOffWaits } from "./confirmed-act";
import { registrarConfigured } from "../capabilities/domains/registrar";
import { wrapUntrusted } from "../platform/cards";
import { recordGrantAudit } from "../platform/audit";
import { attestAnswer, attestationMissing } from "../platform/customer-data";
import { closedFor, MANAGED_REFUSAL, unconfirmedFor } from "../platform/ai-access";
import { APP_USER_DOMAINS, appUserDomainsOfOwner, type AppUsersGroup } from "../capabilities/domains/app-user-domains";

/** The domains apps' users connected (app-user-domains.ts), in their own group */
function appUsersPart(groups: AppUsersGroup[]): Record<string, unknown> {
  if (!groups.length) return {};
  return {
    appUsers: groups,
    appUsersNote: `Domains the users of an app with "domains": true connected themselves: $${(APP_USER_DOMAINS.monthMicros / 1_000_000).toFixed(2)} each a month from the wallet. The app adds and removes them (Cloudflare's API); pending after ${APP_USER_DOMAINS.pendingDays} days: removed.`
  };
}

/** What an admin of the company may do too; the rest is the owner's */
const DNS_ACTIONS: readonly string[] = ["dns", "addRecord", "updateRecord", "deleteRecord"];
const ACTIONS = ["list", "dns", "addRecord", "updateRecord", "deleteRecord", "autoRenew", "move", "transferOut"] as const;

export const DOMAINS_TOOL: McpToolDef = {
  name: "domains",
  description:
    `The domains bought (or moved) here.\n` +
    `[list] Every domain bought or moved here, in all the founder's companies: end date, auto-renew, renewal price (Cloudflare's + 10%); apart, the domains apps' users connected (appUsers).\n` +
    `[dns] Its DNS records, with ids; neededFor: the platform's own.\n` +
    `[addRecord] priority only for MX.\n` +
    `[updateRecord] Not SRV or CAA: delete and add again.\n` +
    `[deleteRecord] By id.\n` +
    `[records] Records only on the founder's word, only where the DNS is here; neededFor ones never change.\n` +
    `[autoRenew] Only on the founder's word. false: it ends on its date, with the website and email on it; it gives a confirm link: only the founder confirms it, with their passkey. true needs a saved card, charged 35 days before the end.\n` +
    `[transferOut] Only on the founder's word: the auth code is emailed within 5 days (not in the first 60 days).\n` +
    `[move] To another company of the founder's (company; app: the app there), as moveToCompany does with kind "domain".`,
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: [...ACTIONS], description: "Default list" },
      domain: { type: "string", description: "e.g. example.com" },
      id: { type: "string", description: "The record's id (domainStatus records)" },
      type: { type: "string", enum: ["A", "AAAA", "CNAME", "TXT", "MX", "SRV", "CAA"] },
      name: { type: "string", description: '"@", a label (www) or the full name' },
      content: { type: "string", description: "The value: an address, a host name or text" },
      priority: { type: "integer", minimum: 0, maximum: 65535, description: "MX only (default 10)" },
      proxied: { type: "boolean", description: "A, AAAA, CNAME: through Cloudflare's proxy (default off)" },
      on: { type: "boolean", description: "true: on; false: off" },
      company: { type: "string", description: "Slug or id" },
      app: { type: "string", description: "move: the app there that its addresses serve (site is the website)" }
    },
    additionalProperties: false
  }
};

const answer = (v: unknown, isError = false): McpCallAnswer => ({ content: [{ type: "text", text: JSON.stringify(v, null, 1) }], isError });
const fail = (error: string, extra: Record<string, unknown> = {}) => answer({ error, ...extra }, true);
const result = (r: { ok: boolean; error?: string; [k: string]: unknown }) => {
  const { ok, ...rest } = r;
  return answer(rest, !ok);
};

export async function runDomainsTool(env: Env, state: McpState, args: Record<string, any>): Promise<McpCallAnswer> {
  const a: Record<string, any> = { ...args, action: args.action ?? "list" };
  const userId = state.grant.user_id;
  if (!ACTIONS.includes(a.action)) return fail(`action: ${ACTIONS.map((x) => `"${x}"`).join(", ")}`);
  // The companies that take only their own organisation's AI, when this
  // connection isn't one (ai-access.ts): none of their domains here, nor in
  // the list of one that waits for its person's word about their AI
  const closed = await closedFor(env.DB, state.grant);
  const waits = a.action === "list" ? await unconfirmedFor(env.DB, state.grant) : null;
  const open = <T extends { company?: string | null }>(l: T[]): T[] => l.filter((d) => !d.company || (!closed.slugs.has(d.company) && !waits?.slugs.has(d.company)));
  if (a.action === "list") {
    const users = appUsersPart(open(await appUserDomainsOfOwner(env.DB, userId).catch((e) => (console.error("app user domains not listed", String(e).slice(0, 200)), []))));
    if (!registrarConfigured(env)) return answer({ domains: [], ...users, note: "No domains are bought or moved here yet. domainStatus price checks one to buy." });
    const list = open(await listOwnerDomains(env, userId, state.origin, !!state.chatgpt));
    const dnsHere = open(await ownerDnsZones(env.DB, userId));
    const asAdmin = open(await adminDnsZones(env.DB, userId));
    return answer({
      domains: list,
      ...(asAdmin.length ? { dnsAsAdmin: asAdmin, dnsAsAdminNote: "In companies the founder is an admin of: dns, addRecord, updateRecord and deleteRecord work on them; renewals, moves and transfers are the owner's." } : {}),
      ...(dnsHere.length ? { dnsHere, dnsHereNote: "Registered elsewhere, DNS here (Use Firmkit DNS): dns, addRecord, updateRecord and deleteRecord work on them." } : {}),
      ...users,
      ...(list.length ? {} : { note: "No domains bought or moved here in the founder's companies. domainStatus price checks one to buy; a domain at another provider is connected with setupDomain." })
    });
  }
  if (!registrarConfigured(env)) return answer({ domains: [], note: "No domains are bought or moved here yet. domainStatus price checks one to buy." });
  if (typeof a.domain !== "string" || !a.domain.trim()) return fail("domain: e.g. example.com (list shows them)");
  const found = await ownedReg(env.DB, userId, a.domain);
  const dnsOnly = found ? null : await ownedDnsZone(env.DB, userId, a.domain);
  const shut = (found ?? dnsOnly)?.company;
  if (shut && closed.ids.has(shut.id)) return fail(MANAGED_REFUSAL);
  if (!found && !dnsOnly) {
    // Not the owner: an admin of its company changes its DNS records, nothing else
    const asAdmin = await adminDnsZone(env.DB, userId, a.domain);
    if (!asAdmin) return fail(`${String(a.domain).slice(0, 100)} isn't a domain bought or moved here in a company the founder owns or is an admin of (list shows them).`);
    if (closed.ids.has(asAdmin.company.id)) return fail(MANAGED_REFUSAL);
    if (!DNS_ACTIONS.includes(a.action)) return fail(`Only the owner of "${asAdmin.company.name}" can do that with ${asAdmin.row.domain}: the founder is an admin there, who may change its DNS records (dns, addRecord, updateRecord, deleteRecord).`);
    // The domain names the company here, so its customer-data tick is asked here
    const missing = await attestationMissing(env.DB, state.grant.id, asAdmin.company.id);
    if (missing) return answer(attestAnswer(state.origin, asAdmin.company, state.grant.id, missing), true);
    return dnsActions(env, state, a, asAdmin.row, asAdmin.company, { admin: true });
  }
  if (dnsOnly) {
    // Registered elsewhere: only its DNS records are managed here
    if (!DNS_ACTIONS.includes(a.action)) return fail(`${dnsOnly.row.domain} is registered elsewhere; only its DNS is here (dns, addRecord, updateRecord, deleteRecord). Renewals and transfers are at its registrar.`);
    return dnsActions(env, state, a, dnsOnly.row, dnsOnly.company);
  }
  const { row, company } = found!;
  const page = domainsPageUrl(state.origin, { slug: company.slug ?? company.id });
  if (!company.slug && a.action !== "dns" && a.action !== "transferOut") return fail(`${row.domain}'s company was deleted: it ends on ${String(row.expires_at || "").slice(0, 10) || "its date"} and isn't renewed. transferOut takes it to another registrar.`);

  switch (a.action) {
    case "dns":
    case "addRecord":
    case "updateRecord":
    case "deleteRecord":
      return dnsActions(env, state, a, row, company);
    case "autoRenew": {
      if (typeof a.on !== "boolean") return fail("on: true (renew every year) or false (cancel: it ends on its date)");
      // Off lets the domain go: the founder confirms it with their passkey (confirmed-act.ts)
      if (!a.on && renewOffWaits(row)) {
        const w = await askRenewOff(env.DB, { userId, grantId: state.grant.id, origin: state.origin, row });
        return answer(w, !!w.error);
      }
      const r = await setDomainAutoRenew(env, row, a.on, state.origin);
      return result(r.ok ? { ...r, renewalPerYearUsd: nextRenewalPriceCents(row) / 100 } : { ...r, page: r.page ?? page });
    }
    case "move": {
      // The move tool's domain kind (mcp-move.ts), from the domain's company
      if (typeof a.company !== "string" || !a.company) return fail("company: the company it goes to (slug or id; listCompanies)");
      return runMoveTool(env, state, { kind: "domain", name: row.domain, from: company.id, to: a.company, ...(typeof a.app === "string" && a.app ? { app: a.app } : {}) });
    }
    case "transferOut": {
      const u = await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<{ email: string | null }>();
      const r = await requestTransferOut(env, { companyId: company.id, domain: row.domain, userEmail: String(u?.email || "") });
      return r.ok ? answer({ requested: true, domain: row.domain, note: r.note ?? `The authorization code is emailed to the registrant within ${DOMAIN_SALES.transferDays} days; then the founder starts the transfer at the new registrar.` }) : fail(r.error);
    }
  }
  return fail("Unknown action.");
}

/** dns, addRecord, updateRecord, deleteRecord: a domain bought here or a
 *  zone moved here (Use Firmkit DNS), in a company the founder owns or is an
 *  admin of. Each change is in the company's activity, with who made it. */
async function dnsActions(env: Env, state: McpState, a: Record<string, any>, row: DnsRow, company: { id: string; slug: string | null }, by: DnsBy = {}): Promise<McpCallAnswer> {
  switch (a.action) {
    case "dns": {
      const d = await dnsOf(env, row);
      if ("error" in d) return fail(d.error);
      return answer({
        domain: row.domain,
        company: company.slug,
        // Values can be anyone's text (TXT): marked as data
        records: wrapUntrusted(
          `DNS records of ${row.domain}`,
          d.records.map((r) => `${r.id} ${r.type} ${r.name} ${r.content}${r.type === "MX" && r.priority !== undefined ? ` priority ${r.priority}` : ""}${r.proxied ? " proxied" : ""}${r.neededFor ? ` [needed: ${r.neededFor}]` : ""}`).join("\n") || "(none)"
        ),
        note: "Each line: id, type, name, value. Records marked needed stay as they are."
      });
    }
    default: {
      if (a.action !== "addRecord" && (typeof a.id !== "string" || !a.id)) return fail("id: the record's id (dns lists them)");
      const paid = await isPaidCompany(env.DB, company.id);
      if (!(await reserveDailyLimit(env.DB, `domain_dns:${company.id}`, paidCeiling(DNS_CHANGES_PER_DAY, paid)))) return fail(`Limit: ${paidCeiling(DNS_CHANGES_PER_DAY, paid)} DNS changes a day per company.${paid ? "" : payLifts(null, false, true)}`);
      const log = (r: { ok: boolean; error?: string; was?: DnsLine; now?: DnsLine }) =>
        recordGrantAudit(env.DB, state.grant.id, { companyId: company.id, via: state.grant.client_name, action: `dns.${a.action}`, detail: dnsDetail(row.domain, r), ok: r.ok });
      const f = { type: a.type, name: a.name, content: a.content, priority: a.priority, proxied: a.proxied };
      if (a.action === "addRecord") {
        const r = await addRecord(env, row, f, by);
        await log(r);
        return r.ok ? answer({ added: true, domain: row.domain, id: r.id ?? null, note: "Live within minutes (DNS caches can take up to the TTL)." }) : fail(r.error);
      }
      if (a.action === "updateRecord") {
        const given = Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined));
        if (!Object.keys(given).length) return fail("Give the fields to change: type, name, content, priority or proxied.");
        const r = await updateRecord(env, row, a.id, given, by);
        await log(r);
        return r.ok ? answer({ updated: true, domain: row.domain, id: a.id }) : fail(r.error);
      }
      const r = await removeRecord(env, row, a.id, by);
      await log(r);
      return r.ok ? answer({ deleted: true, domain: row.domain, id: a.id }) : fail(r.error);
    }
  }
}
